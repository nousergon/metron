/** When the data of a portfolio is older than it should be. */
import { tradingDays } from './trading-days.ts';

/** More trading days than this without new shares put a mark beside the account. */
const MARK = 1;
/** More than this is said on every page. */
const SAY = 3;

/** The trading days that the market's file has up to a day. Past its end nobody knows of one, so none counts. */
function until(list: readonly string[], day: string) {
  return tradingDays(list.filter((one) => one <= day));
}

/** How many of them come after a day. Before the first one it is all of them. */
function daysAfter(day: string, { first, last, between }: ReturnType<typeof tradingDays>) {
  if (first === undefined || last === undefined) return 0;
  return day < first ? 1 + (between(first, last)?.length ?? 0) : (between(day, last)?.length ?? 0);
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

/** What is old enough to say so on every page. Without trading days nobody can tell. */
export function old({ today, tradingDays: list, sharesAsOf, evenings }: Input) {
  const days = until(list, today);
  // Today's evening comes after its close, so only an earlier day can be missed.
  const closed = tradingDays(list.filter((day) => day < today)).last;
  if (!closed) return { evening: null, accounts: [] };
  const last = [...evenings.values()].flat().sort().at(-1);
  return {
    evening: last && last < closed ? { last, closed } : null,
    accounts: [...evenings.keys()].flatMap((account) => {
      const day = sharesAsOf.get(account) ?? null;
      return day === null || daysAfter(day, days) > SAY ? [{ account, day }] : [];
    }),
  };
}
