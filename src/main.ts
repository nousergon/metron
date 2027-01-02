import { resourceUsage } from 'node:process';
import { arrayBuffer } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { source } from './data/source.ts';
import { features } from './features/list.ts';
import { EveningJobError, recordEvening } from './jobs/evening.ts';
import { figures } from './jobs/figures.ts';
import { open } from './store/db.ts';
import { load } from './store/portfolio.ts';
import { TakeInError, takeIn } from './store/take-in.ts';
import { upgrade } from './store/upgrade.ts';

const verb = process.argv[2];
const command = verb === 'evening' || verb === 'figures' ? verb : 'take-in';
const started = performance.now();
let at = 'arguments';
try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { market: { type: 'string' }, portfolio: { type: 'string' } },
  });
  const { market = '', portfolio = '' } = values;
  const given = Object.entries(values).flatMap(([name, value]) => (value ? [name] : []));
  const needed = { evening: 'market', figures: 'market,portfolio', 'take-in': '' }[command];
  if (positionals.join() !== command || given.sort().join() !== needed) throw new Error();
  at = 'database connection';
  const url = process.env.METRON_DATABASE_URL;
  if (!url) throw new Error();
  const db = await open(url);
  let lines: object[];
  try {
    if (command === 'figures') {
      at = 'reading the portfolio';
      const stored = await load(db, portfolio);
      at = 'reading the market';
      const data = await source(stored, { market, now: new Date().toISOString() });
      at = 'calculating';
      lines = await figures(features, portfolio, data);
    } else {
      at = 'database upgrade';
      if ((await upgrade(db)).unknown.length) throw new Error();
      if (command === 'evening') {
        const counts = await recordEvening(db, market);
        const milliseconds = Math.round(performance.now() - started);
        lines = [{ ...counts, milliseconds, peakMb: resourceUsage().maxRSS / 1024 }];
      } else {
        at = 'standard input';
        const input = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
          await arrayBuffer(process.stdin),
        );
        at = 'import';
        lines = [await takeIn(db, input)];
      }
    }
    at = 'database close';
  } finally {
    await db.end();
  }
  console.log(lines.map((line) => JSON.stringify(line)).join('\n'));
  if (command === 'figures') {
    const unknown = lines.filter((line) => 'value' in line && line.value === null).length;
    console.error(JSON.stringify({ figures: lines.length, unknown }));
  }
} catch (error) {
  console.error(
    error instanceof TakeInError || error instanceof EveningJobError ? error.message : `Error: ${command} ${at}`,
  );
  process.exitCode = 1;
}
