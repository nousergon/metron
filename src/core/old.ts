/** When the data of a portfolio is older than it should be. */
import { tradingDays } from './trading-days.ts';

/** More trading days than this without new shares put a mark beside the account. */
const MARK = 1;
/** More than this is said on every page. */
const SAY = 3;
/** So many weekdays without a price can't all be holidays of the market. */
const STOPPED = 2;
const DAY = 86_400_000;

/** The trading days that the market's file has up to a day. Past its end nobody knows of one, so none counts. */
function until(list: readonly string[], day: string) {
  return tradingDays(list.filter((one) => one <= day));
}

/** How many of them come after a day. Before the first one it is all of them. */
function daysAfter(day: string, { first, last, between }: ReturnType<typeof tradingDays>) {
  if (first === undefined || last === undefined) return 0;
  return day < first ? 1 + (between(first, last)?.length ?? 0) : (between(day, last)?.length ?? 0);
}

/** Whether the prices have stopped: as many weekdays lie between their newest day and today, neither of them counted. */
function stopped(newest: string, today: string) {
  let weekdays = 0;
  for (let time = Date.parse(newest) + DAY; time < Date.parse(today) && weekdays < STOPPED; time += DAY) {
    if (new Date(time).getUTCDay() % 6) weekdays++;
  }
  return weekdays >= STOPPED;
}

export function stale(sharesDay: string, list: readonly string[], today: string) {
  return daysAfter(sharesDay, until(list, today)) > MARK;
}

type Input = {
  today: string;
  tradingDays: readonly string[];
  /** The day of the last complete list of shares, by account. */
  sharesAsOf: ReadonlyMap<string, string>;
  /** The days of the evenings of each account. */
  evenings: ReadonlyMap<string, readonly string[]>;
};

/**
 * What is old enough to say so on every page. `prices` has the newest day with closes if they have stopped, and no day
 * if there are none. Then nobody can tell how old the rest is.
 */
export function old({ today, tradingDays: list, sharesAsOf, evenings }: Input) {
  const days = until(list, today);
  const newest = days.last ?? null;
  const prices = newest === null || stopped(newest, today) ? { day: newest } : null;
  // Today's evening comes after its close, so only an earlier day can be missed.
  const closed = tradingDays(list.filter((day) => day < today)).last;
  if (!closed) return { prices, evening: null, accounts: [] };
  const last = [...evenings.values()].flat().sort().at(-1);
  return {
    prices,
    evening: last && last < closed ? { last, closed } : null,
    accounts: [...evenings.keys()].flatMap((account) => {
      const day = sharesAsOf.get(account) ?? null;
      return day === null || daysAfter(day, days) > SAY ? [{ account, day }] : [];
    }),
  };
}
