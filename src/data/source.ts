import { choose } from '../core/choice.ts';
import { rateOf } from '../core/values.ts';
import type { StoredAccount } from '../store/portfolio.ts';
import { facts } from './filings.ts';
import { about, benchmark, canNameFile, history, quotes, rate } from './market.ts';
import { members } from './members.ts';
import { indexFunds } from './sample.ts';

/** The name that the pages show and the address lists between commas. */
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

/** Reads each name once and leaves out what has no file. */
async function readAll<T>(names: Iterable<string>, read: (name: string) => Promise<T | null>) {
  const found = await Promise.all(Array.from(new Set(names), async (name) => [name, await read(name)] as const));
  return found.flatMap(([name, one]) => (one === null ? [] : [[name, one] as const]));
}

/** Without a prototype, so that a symbol or an account named `constructor` is missing when it has no entry. */
function record<T>(entries: Iterable<readonly [string, T]>): Record<string, T> {
  return Object.assign(Object.create(null), Object.fromEntries(entries));
}

/** A stored portfolio and the folder with the market's files, in the form of the sample. */
export async function source(stored: readonly StoredAccount[], { market, now }: { market: string; now: string }) {
  const accounts = named(stored);
  const details = new Map(Object.entries((await about(market))?.symbols ?? {}));
  const transactions = accounts.flatMap(([account, { statement }]) =>
    (statement?.transactions ?? []).map((one) => ({ ...one, account })),
  );
  const counted = accounts.flatMap(([account, one]) => one.counted.map((row) => ({ ...row, account })));

  const priced = [...stored.flatMap(({ statement }) => statement?.holdings.rows ?? []), ...indexFunds];
  const traded = transactions.flatMap((one) => ('symbol' in one && one.symbol ? [one.symbol] : []));
  // The name of a bond can hold a slash, which no file does.
  const symbols = new Set([benchmark, ...priced.map(({ symbol }) => symbol), ...traded].filter(canNameFile));
  const files = new Map(await readAll(symbols, (symbol) => history(market, symbol)));
  const indexHistory = files.get(benchmark)?.rows;
  if (!indexHistory?.length) throw new Error(`Missing prices of ${benchmark}`);
  const current = new Map(
    Object.entries((await quotes(market, files))?.quotes ?? {}).filter(([symbol]) => symbols.has(symbol)),
  );
  // Prices in a currency in which nobody holds the symbol would give a wrong value.
  const fits = ([name, { currency }]: readonly [string, { currency: string }]) => {
    const same = priced.filter(({ symbol }) => symbol === name);
    return !same.length || same.some((one) => one.currency === currency);
  };
  const histories = [...files].filter(fits).map(([symbol, { rows }]) => [symbol, rows] as const);

  const holdings = accounts.flatMap(([account, { statement, holdingsDay }]) =>
    (statement?.holdings.rows ?? []).map(({ value, ...holding }) => {
      const security = details.get(holding.symbol);
      const prices = files.get(holding.symbol) ?? current.get(holding.symbol);
      return {
        ...holding,
        account,
        ...(prices && prices.currency !== holding.currency && { otherCurrency: true }),
        ...(security && { name: security.name, kind: security.kind }),
        ...(value !== null && holdingsDay !== null && { brokerValue: value, brokerDay: holdingsDay }),
      };
    }),
  );

  const currencies = [
    ...holdings.map(({ currency }) => currency),
    ...transactions.flatMap((one) => (one.kind === 'exchange' ? [one.currency, one.toCurrency] : one.currency)),
    ...stored.flatMap(({ statement }) => (statement?.cash ?? []).map(({ currency }) => currency)),
  ].filter((currency) => currency !== 'USD');
  const rates = await readAll(currencies, (currency) => rate(market, currency));

  const portfolio = {
    accounts: Object.fromEntries(
      accounts.map(([name, { evenings }]) => [
        name,
        evenings.map(({ cash, ...evening }) => ({ ...evening, cash: cash === null ? null : { USD: cash } })),
      ]),
    ),
    transactions,
    counted,
    // A rate that no value may use is a gap, as on a day without one.
    ratesByDay: record(
      rates.map(([currency, { rows }]) => [
        currency,
        Object.fromEntries(
          rows
            .filter(({ close }) => rateOf(currency, { [currency]: close }) !== null)
            .map(({ day, close }) => [day, close]),
        ),
      ]),
    ),
    taxTypes: Object.fromEntries(accounts.map(([name, { account }]) => [name, account.taxType])),
    holdings,
    members: await members(market, benchmark),
    indexHistory,
  };
  const reports = await readAll(
    holdings.map(({ symbol }) => symbol),
    (symbol) => facts(market, symbol),
  );
  return {
    reports: record(reports),
    portfolio,
    holdings,
    history: choose(portfolio, []).history,
    market: {
      now,
      closes: record(
        histories.flatMap(([symbol, rows]) =>
          rows.slice(-1).map(({ day, close }) => [symbol, { day, close }] as const),
        ),
      ),
      rates: record(rates.map(([currency, { rows }]) => [currency, rows.at(-1)?.close])),
      histories: record(histories),
      indexHistory,
      indexQuote: current.get(benchmark) ?? null,
      quotes: record([...current].filter(fits)),
    },
    freshness: {
      tradingDays: indexHistory.map(({ day }) => day),
      sharesAsOf: record(
        accounts.flatMap(([name, { holdingsDay }]) => (holdingsDay === null ? [] : [[name, holdingsDay] as const])),
      ),
    },
  };
}
