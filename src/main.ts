import { resourceUsage } from 'node:process';
import { arrayBuffer } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { choose } from './core/choice.ts';
import { dailyReturns } from './core/daily-returns.ts';
import { tradingDays } from './core/trading-days.ts';
import { savedQuotes } from './data/market.ts';
import { SnapshotError, source } from './data/source.ts';
import { features } from './features/list.ts';
import { AccountError, addAccount } from './jobs/account.ts';
import { addsUp } from './jobs/adds-up.ts';
import { compareWithBrokers } from './jobs/against-broker.ts';
import { explain, readFigures, storeComparison } from './jobs/compare.ts';
import { EveningJobError, recordEvening } from './jobs/evening.ts';
import { figures, liveFigures } from './jobs/figures.ts';
import { countStreak } from './jobs/streak.ts';
import { failed, sync } from './jobs/sync.ts';
import { isDay } from './parts/positions.ts';
import { open } from './store/db.ts';
import { load } from './store/portfolio.ts';
import { TakeInError, takeIn } from './store/take-in.ts';
import { upgrade } from './store/upgrade.ts';

const needs = {
  account: '',
  'adds-up': 'market,portfolio',
  'against-broker': 'market',
  compare: 'market,portfolio',
  'daily-returns': 'market,portfolio',
  evening: 'market',
  explain: 'from,name,reason',
  figures: 'market,portfolio',
  streak: 'market,portfolio',
  sync: '',
  'take-in': '',
};
const readsOnly = ['adds-up', 'daily-returns', 'figures', 'streak'];
/** The one option of a command that can be left out. */
const optional: Partial<Record<keyof typeof needs, string>> = {
  compare: 'quotes',
  explain: 'account',
  figures: 'quotes',
};
const verb = process.argv[2] ?? '';
const command = Object.hasOwn(needs, verb) ? (verb as keyof typeof needs) : 'take-in';
const started = performance.now();
let at = 'arguments';

async function standardInput() {
  at = 'standard input';
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await arrayBuffer(process.stdin));
}

try {
  const { positionals, tokens, values } = parseArgs({
    allowPositionals: true,
    options: {
      account: { type: 'string' },
      from: { type: 'string' },
      market: { type: 'string' },
      name: { type: 'string' },
      portfolio: { type: 'string' },
      quotes: { type: 'string' },
      reason: { type: 'string' },
    },
    tokens: true,
  });
  // Each option once, and none that is empty or of another command.
  const given = tokens.flatMap((one) => (one.kind === 'option' ? [one.name] : []));
  const { market = '', portfolio = '', account = '', name = '', from = '', reason = '', quotes } = values;
  const all = [needs[command], optional[command]].join().split(',').sort().join();
  if (positionals.join() !== command || ![needs[command], all].includes(given.sort().join())) throw new Error();
  if (Object.values(values).some((one) => !one.trim()) || (command === 'explain' && !isDay(from))) throw new Error();
  at = 'database connection';
  const url = process.env.METRON_DATABASE_URL;
  if (!url) throw new Error();
  const db = await open(url);
  let lines: object[];
  /** What `lines` has and lacks, for the error output. */
  let counted: object | undefined;
  try {
    if (!readsOnly.includes(command)) {
      at = 'database upgrade';
      if ((await upgrade(db)).unknown.length) throw new Error();
    }
    if (['adds-up', 'compare', 'daily-returns', 'figures'].includes(command)) {
      const other = command === 'compare' ? readFigures(await standardInput(), portfolio) : null;
      at = 'reading the portfolio';
      const stored = await load(db, portfolio);
      at = 'reading the quotes';
      const saved = quotes === undefined ? undefined : await savedQuotes(quotes);
      if (saved && !isDay(saved.day)) throw new Error();
      at = 'reading the market';
      const data = await source(stored, { market, saved });
      at = 'calculating';
      const all = command === 'figures' || other ? await figures(features, portfolio, data) : [];
      const ours = saved ? liveFigures(all) : all;
      if (command === 'daily-returns') {
        const { portfolio: chosen, history } = choose(data.portfolio, []);
        const { returns, unknown } = dailyReturns(
          { evenings: chosen.observations, transactions: history.transactions, ratesByDay: history.ratesByDay },
          tradingDays(data.market.indexHistory.map(({ day }) => day)),
        );
        // Without a known return the counts alone say why there is no list.
        if (!returns.length) process.exitCode = 1;
        // The name and the fields are those that the reader knows.
        lines = returns.length ? [{ schema_version: 'metron_personal_returns.v1', returns }] : [];
        counted = { returns: returns.length, unknown };
      } else if (command === 'adds-up') {
        const result = await addsUp(features, data);
        if (result.wrong) process.exitCode = 1;
        lines = [result];
      } else if (other) {
        at = 'finding the evening';
        const day = saved?.day ?? data.market.indexHistory.at(-1)?.day;
        const evenings = Object.values(data.portfolio.accounts);
        const recorded = evenings.every((some) => some.some((one) => one.day === day));
        if (!day || !(saved || recorded)) throw new Error();
        at = 'comparing';
        lines = [await storeComparison(db, { day, portfolio, other, ours })];
      } else {
        lines = ours;
        counted = { figures: ours.length, unknown: ours.filter((one) => one.value === null).length };
      }
    } else if (command === 'against-broker') {
      const step = (next: string) => {
        at = next;
      };
      lines = [await compareWithBrokers(db, market, step)];
    } else if (command === 'evening') {
      const counts = await recordEvening(db, market);
      const milliseconds = Math.round(performance.now() - started);
      lines = [{ ...counts, milliseconds, peakMb: resourceUsage().maxRSS / 1024 }];
    } else if (command === 'streak') {
      at = 'counting';
      lines = [await countStreak(db, { market, portfolio })];
    } else if (command === 'explain') {
      at = 'explaining';
      await explain(db, { name, account, from, reason });
      lines = [{ explained: 1 }];
    } else if (command === 'account') {
      const input = await standardInput();
      at = 'adding';
      lines = [await addAccount(db, input, process.env.METRON_ACCOUNT_KEY)];
    } else if (command === 'sync') {
      const counts = await sync(db, process.env);
      if (counts.failure) process.exitCode = 1;
      lines = [counts];
    } else {
      const input = await standardInput();
      at = 'import';
      lines = [await takeIn(db, input)];
    }
    at = 'database close';
  } finally {
    await db.end();
  }
  for (const line of lines) console.log(JSON.stringify(line));
  if (counted) console.error(JSON.stringify(counted));
} catch (error) {
  if (command === 'sync') console.log(JSON.stringify(failed(at)));
  else {
    const named = [AccountError, TakeInError, EveningJobError, SnapshotError].some((kind) => error instanceof kind);
    console.error(named ? (error as Error).message : `Error: ${command} ${at}`);
  }
  process.exitCode = 1;
}
