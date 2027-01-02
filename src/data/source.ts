/** Makes the object that the pages take from a stored portfolio and the folder with the market's files. */
import { fromStatement } from '../core/broker-lots.ts';
import { choose } from '../core/choice.ts';
import { rateOf } from '../core/values.ts';
import type { StoredAccount } from '../store/portfolio.ts';
import { facts } from './filings.ts';
import { about, canNameFile, history, quotes, rate } from './market.ts';
import { members } from './members.ts';
import { indexFunds } from './sample.ts';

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

export async function source(stored: readonly StoredAccount[], { market, now }: { market: string; now: string }) {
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

  const uses = [...held, ...lots, ...traded, ...indexFunds];
  const files = await readAll([index, ...uses.map(({ symbol }) => symbol)], (symbol) => history(market, symbol));
  const indexHistory = files.get(index)?.rows;
  if (!indexHistory?.length) throw new Error('Missing prices of the index');
  const quoted = new Map(await quotes(market, files));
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
  const rates = Array.from(await readAll(currencies, (currency) => rate(market, currency)), ([currency, file]) => {
    const rows = (file?.rows ?? []).filter(({ close }) => rateOf(currency, { [currency]: close }) !== null);
    return [currency, rows.map(({ day, close }) => [day, close] as const)] as const;
  });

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
      accounts.flatMap(([name, { statement }]) =>
        statement ? [[name, fromStatement({ ...statement, account: { id: name } })] as const] : [],
      ),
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
      now,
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
