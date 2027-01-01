import { choose } from '../core/choice.ts';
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

/** A stored portfolio and the folder with the market's files, in the form of the sample. */
export async function source(stored: readonly StoredAccount[], { market, now }: { market: string; now: string }) {
  const accounts = named(stored);
  const details = new Map(Object.entries((await about(market))?.symbols ?? {}));
  const holdings = accounts.flatMap(([account, { statement, holdingsDay }]) =>
    (statement?.holdings.rows ?? []).map(({ value, ...holding }) => {
      const security = details.get(holding.symbol);
      return {
        ...holding,
        account,
        ...(security && { name: security.name, kind: security.kind }),
        ...(value !== null && holdingsDay !== null && { brokerValue: value, brokerDay: holdingsDay }),
      };
    }),
  );
  const transactions = accounts.flatMap(([account, { statement }]) =>
    (statement?.transactions ?? []).map((one) => ({ ...one, account })),
  );
  const counted = accounts.flatMap(([account, one]) => one.counted.map((row) => ({ ...row, account })));

  const priced = [...holdings, ...indexFunds];
  const traded = transactions.flatMap((one) => ('symbol' in one && one.symbol ? [one.symbol] : []));
  // The name of a bond can hold a slash, which no file does.
  const symbols = new Set([benchmark, ...priced.map(({ symbol }) => symbol), ...traded].filter(canNameFile));
  // A price in another currency than the holding's would give a wrong value.
  const fits = ([name, { currency }]: readonly [string, { currency: string }]) =>
    priced.every((one) => one.symbol !== name || one.currency === currency);
  const files = await readAll(symbols, (symbol) => history(market, symbol));
  const indexHistory = files.find(([symbol]) => symbol === benchmark)?.[1].rows;
  if (!indexHistory?.length) throw new Error(`Missing prices of ${benchmark}`);
  const histories = files.filter(fits).map(([symbol, { rows }]) => [symbol, rows] as const);
  const current = Object.entries((await quotes(market))?.quotes ?? {}).filter(([symbol]) => symbols.has(symbol));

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
    ratesByDay: Object.fromEntries(
      rates.map(([currency, { rows }]) => [currency, Object.fromEntries(rows.map(({ day, close }) => [day, close]))]),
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
    reports: Object.fromEntries(reports),
    portfolio,
    holdings,
    history: choose(portfolio, []).history,
    market: {
      now,
      closes: Object.fromEntries(
        histories.flatMap(([symbol, rows]) => rows.slice(-1).map(({ day, close }) => [symbol, { day, close }])),
      ),
      rates: Object.fromEntries(rates.map(([currency, { rows }]) => [currency, rows.at(-1)?.close])),
      histories: Object.fromEntries(histories),
      indexHistory,
      indexQuote: current.find(([symbol]) => symbol === benchmark)?.[1] ?? null,
      quotes: Object.fromEntries(current.filter(fits)),
    },
    freshness: {
      tradingDays: indexHistory.map(({ day }) => day),
      sharesAsOf: Object.fromEntries(
        accounts.flatMap(([name, { holdingsDay }]) => (holdingsDay === null ? [] : [[name, holdingsDay]])),
      ),
    },
  };
}
