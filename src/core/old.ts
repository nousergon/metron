/** When the data of a portfolio is older than it should be. */

/** More trading days than this without new shares put a mark beside the account. */
const MARK = 1;
/** More than this is said on every page. */
const SAY = 3;

/** The number of trading days after a day, today's among them once it is in the list. */
function daysAfter(day: string, tradingDays: readonly string[], today: string) {
  return new Set(tradingDays.filter((one) => one > day && one <= today)).size;
}

export function stale(sharesDay: string, tradingDays: readonly string[], today: string) {
  return daysAfter(sharesDay, tradingDays, today) > MARK;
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
export function old({ today, tradingDays, sharesAsOf, evenings }: Input) {
  // Today's evening comes after its close, so only an earlier day can be missed.
  const closed = tradingDays
    .filter((day) => day < today)
    .sort()
    .at(-1);
  if (!closed) return { evening: null, accounts: [] };
  const last = [...evenings.values()].flat().sort().at(-1);
  return {
    evening: last && last < closed ? { last, closed } : null,
    accounts: [...evenings.keys()].flatMap((account) => {
      const day = sharesAsOf.get(account) ?? null;
      return day === null || daysAfter(day, tradingDays, today) > SAY ? [{ account, day }] : [];
    }),
  };
}
