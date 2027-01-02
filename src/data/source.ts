/** Makes the object that the pages take from a stored portfolio and the folder with the market's files. */
import { fromStatement } from '../core/broker-lots.ts';
import { choose } from '../core/choice.ts';
import { newYorkDay } from '../core/prices-now.ts';
import { rateOf } from '../core/values.ts';
import { marketDate } from '../parts/positions.ts';
import type { StoredAccount } from '../store/portfolio.ts';
import { facts } from './filings.ts';
import { about, canNameFile, history, quotes, rate, type SavedQuotes } from './market.ts';
import { members, sectorMembers } from './members.ts';
import { factorFunds, indexFunds, sectorFunds } from './sample.ts';

export const index = 'SPY';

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

/** An account as it was known in the evening of a day. What came later is left out. */
function until(day: string, one: StoredAccount): StoredAccount {
  const { statement, holdingsDay } = one;
  // Only the newest holdings are stored, so those of an earlier day can't be told from a later or an incomplete list.
  if (!statement?.holdings.complete || holdingsDay === null || holdingsDay > day) {
    throw new SnapshotError('The holdings of an account are incomplete or newer than the last close');
  }
  return {
    ...one,
    statement: {
      ...statement,
      transactions: statement.transactions.filter(({ date }) => date <= day),
      closedLots: statement.closedLots.filter(({ closed }) => closed <= day),
    },
    counted: one.counted.filter(({ date }) => date <= day),
    evenings: one.evenings.filter((evening) => evening.day <= day),
  };
}

/**
 * Without a time, it is the evening of the index's last close: no quotes, and nothing of a later day. With saved quotes,
 * it is their time, with the closes of the days before. The filings have no such limit.
 */
export async function source(
  all: readonly StoredAccount[],
  { market, now, saved }: { market: string; now?: string; saved?: SavedQuotes | undefined },
) {
  const indexFile = await history(market, index);
  const indexHistory = saved ? indexFile?.rows.filter(({ day }) => day < saved.day) : indexFile?.rows;
  const lastClose = indexHistory?.at(-1)?.day;
  if (!indexHistory || !lastClose) throw new Error('Missing prices of the index');
  const stored = now
    ? all
    : all.map((one) => {
        const known = until(saved?.day ?? lastClose, one);
        // The evening of the quotes' own day is recorded after them.
        return saved ? { ...known, evenings: known.evenings.filter(({ day }) => day < saved.day) } : known;
      });
  // Another market can have closed on a day on which the index did not.
  const closed = (day: string) => (saved ? day < saved.day : day <= lastClose);
  const known = <T extends { rows: { day: string }[] }>(file: T | null): T | null =>
    file && !now ? { ...file, rows: file.rows.filter(({ day }) => closed(day)) } : file;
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
  // Without a time, after the close in New York on that day, in summer and in winter.
  const time = saved?.now ?? now ?? `${lastClose}T23:00:00Z`;
  const today = marketDate.format(new Date(time));
  // The pages leave out a trade of a later day: nothing that it buys is there yet, and nothing that it sells is gone.
  const ownLots = (id: string, statement: NonNullable<StoredAccount['statement']>) =>
    fromStatement({
      ...statement,
      account: { id },
      transactions: statement.transactions.flatMap((one) => (one.date <= today ? [{ ...one, account: id }] : [])),
      openLots: {
        ...statement.openLots,
        rows: statement.openLots.rows.filter(({ acquired }) => acquired === null || acquired <= today),
      },
      closedLots: statement.closedLots.filter(({ closed }) => closed <= today),
    });
  const files = await readAll([index, ...uses.map(({ symbol }) => symbol)], async (symbol) =>
    known(await history(market, symbol)),
  );
  const quoted = new Map(now || saved ? await quotes(market, files, saved) : []);
  // The quote of the index says which day it is. Without it, the changes would be those of the day before.
  if (saved && newYorkDay(quoted.get(index)?.at ?? '') !== saved.day) throw new Error('Missing quote of the index');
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
    lots: record(
      accounts.flatMap(([name, { statement }]) => (statement ? [[name, ownLots(name, statement)] as const] : [])),
    ),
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
      now: time,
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
