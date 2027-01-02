/** Makes the object that the pages take from a stored portfolio and the folder with the market's files. */
import { choose } from '../core/choice.ts';
import { rateOf } from '../core/values.ts';
import type { StoredAccount } from '../store/portfolio.ts';
import { facts } from './filings.ts';
import { about, canNameFile, history, quotes, rate, type SavedQuotes } from './market.ts';
import { members, sectorMembers } from './members.ts';
import { factorFunds, indexFunds, sectorFunds } from './sample.ts';

const index = 'SPY';

/** Each account under the name that the pages show and the address lists between commas. */
function named(stored: readonly StoredAccount[]) {
  const accounts = new Map<string, StoredAccount>();
  for (const one of stored) {
    const wanted = one.account.name.replaceAll(',', ' ');
    let name = wanted;
    for (let count = 2; accounts.has(name); count++) name = `${wanted} ${count}`;
    accounts.set(name, one);
  }
  return [...accounts];
}

/** Reads each name once. One that can't name a file has none. */
async function readAll<T>(names: Iterable<string>, read: (name: string) => Promise<T | null>) {
  return new Map(
    await Promise.all(
      Array.from(new Set(names), async (name) => [name, canNameFile(name) ? await read(name) : null] as const),
    ),
  );
}

/** Without a prototype, so that a symbol or an account named `constructor` has an entry only if it got one. */
function record<T>(entries: Iterable<readonly [string, T]>): Record<string, T> {
  return Object.assign(Object.create(null), Object.fromEntries(entries));
}

export class SnapshotError extends Error {}

/** An account as it was known on a day, with the evenings until `lastEvening`. What came later is left out. */
function until(day: string, lastEvening: string, one: StoredAccount): StoredAccount {
  const { statement, holdingsDay } = one;
  // Only the newest holdings are stored, so those of an earlier day can't be told from a later or an incomplete list.
  if (!statement?.holdings.complete || holdingsDay === null || holdingsDay > day) {
    throw new SnapshotError('The holdings of an account are incomplete or newer than the day of the prices');
  }
  return {
    ...one,
    statement: {
      ...statement,
      transactions: statement.transactions.filter(({ date }) => date <= day),
      closedLots: statement.closedLots.filter(({ closed }) => closed <= day),
    },
    counted: one.counted.filter(({ date }) => date <= day),
    evenings: one.evenings.filter((evening) => evening.day <= lastEvening),
  };
}

/**
 * Without a time, it is the evening of the index's last close: no quotes, and nothing of a later day. The filings have
 * no such limit. With saved quotes, it is the time of the newest one: they are the prices of their day, and no close or
 * evening of that day counts, so that they give the same when those are there.
 */
export async function source(
  all: readonly StoredAccount[],
  { market, ...time }: { market: string; now?: string; saved?: SavedQuotes | undefined },
) {
  const { saved } = time;
  const now = saved ? saved.now : time.now;
  const indexFile = await history(market, index);
  const indexHistory = indexFile?.rows.filter(({ day }) => !saved || day < saved.day);
  const lastClose = indexHistory?.at(-1)?.day;
  if (!indexHistory || !lastClose) throw new Error('Missing prices of the index');
  const past = saved || !now;
  const stored = past ? all.map((one) => until(saved?.day ?? lastClose, lastClose, one)) : all;
  const known = <T extends { rows: { day: string }[] }>(file: T | null): T | null =>
    file && past ? { ...file, rows: file.rows.filter(({ day }) => day <= lastClose) } : file;
  const accounts = named(stored);
  const of = <T>(rows: (one: StoredAccount) => readonly T[] | undefined) =>
    accounts.flatMap(([account, one]) => (rows(one) ?? []).map((row) => ({ ...row, account })));
  // Each account has its own in order. The pages take them all as one list, oldest first.
  const inOrder = <T extends { date: string }>(rows: T[]) => rows.sort((a, b) => a.date.localeCompare(b.date));
  const transactions = inOrder(of(({ statement }) => statement?.transactions));
  const held = of(({ statement }) => statement?.holdings.rows);
  const traded = transactions.flatMap((one) => ('quantity' in one ? [one] : []));
  const lots = stored.flatMap(({ statement }) => [
    ...(statement?.openLots.rows ?? []),
    ...(statement?.closedLots ?? []),
  ]);

  const uses = [...held, ...lots, ...traded, ...indexFunds, ...factorFunds, ...sectorFunds];
  const files = await readAll([index, ...uses.map(({ symbol }) => symbol)], async (symbol) =>
    known(await history(market, symbol)),
  );
  const quoted = new Map(now ? await quotes(market, files, saved) : []);
  // Its quote says which day it is. Without it the other prices would count as those of another day.
  if (saved && !quoted.has(index)) throw new SnapshotError('The quotes lack the index');
  // The calculations know a stock by its symbol alone. One that is stored in another currency than that of its prices
  // may be another listing, and they would value both at the same price.
  const unlike = new Set(
    uses.flatMap(({ symbol, currency }) =>
      currency === (files.get(symbol) ?? quoted.get(symbol))?.currency ? [] : [symbol],
    ),
  );
  const histories = [...files].flatMap(([symbol, file]) =>
    file && !unlike.has(symbol) ? [[symbol, file.rows] as const] : [],
  );

  const currencies = [
    ...[...uses, ...transactions].map(({ currency }) => currency),
    ...transactions.flatMap((one) => (one.kind === 'exchange' ? [one.toCurrency] : [])),
    ...stored.flatMap(({ statement }) => (statement?.cash ?? []).map(({ currency }) => currency)),
  ].filter((currency) => currency !== 'USD');
  // A rate that no value may use is a gap, as on a day without one.
  const rates = Array.from(
    await readAll(currencies, async (currency) => known(await rate(market, currency))),
    ([currency, file]) => {
      const rows = (file?.rows ?? []).filter(({ close }) => rateOf(currency, { [currency]: close }) !== null);
      return [currency, rows.map(({ day, close }) => [day, close] as const)] as const;
    },
  );

  const days = new Map(
    accounts.flatMap(([name, { holdingsDay }]) => (holdingsDay === null ? [] : [[name, holdingsDay] as const])),
  );
  const details = new Map(Object.entries((await about(market))?.symbols ?? {}));
  const portfolio = {
    accounts: record(
      accounts.map(([name, { evenings }]) => [
        name,
        evenings.map(({ cash, ...evening }) => ({ ...evening, cash: cash === null ? null : { USD: cash } })),
      ]),
    ),
    transactions,
    counted: inOrder(of(({ counted }) => counted)),
    ratesByDay: record(rates.map(([currency, closes]) => [currency, record(closes)])),
    taxTypes: record(accounts.map(([name, { account }]) => [name, account.taxType])),
    holdings: held.map(({ value, ...holding }) => {
      const security = details.get(holding.symbol);
      const brokerDay = days.get(holding.account);
      return {
        ...holding,
        ...(security && { name: security.name, kind: security.kind }),
        ...(value !== null && brokerDay && { brokerValue: value, brokerDay }),
      };
    }),
    members: await members(market, index),
    sectorMembers: await sectorMembers(market, index),
    securities: record([...details].map(([symbol, { kind, sector }]) => [symbol, { kind, sector }] as const)),
    indexHistory,
  };
  const reports = await readAll(
    held.map(({ symbol }) => symbol).filter((symbol) => !unlike.has(symbol)),
    (symbol) => facts(market, symbol),
  );
  const { holdings, history: counted } = choose(portfolio, []);
  return {
    reports: record(reports),
    portfolio,
    holdings,
    history: counted,
    market: {
      // After the close in New York on that day, in summer and in winter.
      now: now ?? `${lastClose}T23:00:00Z`,
      closes: record(
        histories.flatMap(([symbol, rows]) =>
          rows.slice(-1).map(({ day, close }) => [symbol, { day, close }] as const),
        ),
      ),
      rates: record(rates.map(([currency, closes]) => [currency, closes.at(-1)?.[1]])),
      histories: record(histories),
      indexHistory,
      indexQuote: quoted.get(index) ?? null,
      quotes: record([...quoted].filter(([symbol]) => !unlike.has(symbol))),
    },
    freshness: {
      tradingDays: indexHistory.map(({ day }) => day),
      sharesAsOf: record(days),
    },
  };
}
