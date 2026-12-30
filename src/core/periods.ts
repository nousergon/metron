/** Which days belong to today, this month, this year and twelve months. */

export type Period = { from: string; to: string };

export type Periods = {
  month: Period | null;
  year: Period | null;
  twelveMonths: Period | null;
  today?: Period | null;
};

export type PeriodsInput = {
  days: readonly string[];
  today?: string;
  tradingDays?: readonly string[];
  lastClosedDay?: string;
};

const DAY = 86_400_000;

function shiftDay(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

function lastOnOrBefore(days: readonly string[], day: string, allowed?: ReadonlySet<string>): string | undefined {
  let found: string | undefined;
  for (const one of days) {
    if (one > day) break;
    if (allowed === undefined || allowed.has(one)) found = one;
  }
  return found;
}

function lastBefore(days: readonly string[], day: string): string | undefined {
  let found: string | undefined;
  for (const one of days) {
    if (one >= day) break;
    found = one;
  }
  return found;
}

function period(from: string | undefined, to: string | undefined): Period | null {
  if (from === undefined || to === undefined || from === to) return null;
  return { from, to };
}

/** Finds the days of each period. Values are stored days; the input is not changed. */
export function periods({ days, today, tradingDays, lastClosedDay }: PeriodsInput): Periods {
  const sorted = [...days].sort();
  const newest = sorted[sorted.length - 1];
  const first = sorted[0];

  const month = newest === undefined ? null : period(lastBefore(sorted, `${newest.slice(0, 7)}-01`) ?? first, newest);
  const year = newest === undefined ? null : period(lastBefore(sorted, `${newest.slice(0, 4)}-01-01`) ?? first, newest);
  const twelveMonths =
    newest === undefined || today === undefined
      ? null
      : period(lastOnOrBefore(sorted, shiftDay(today, -365)) ?? first, newest);

  const result: Periods = { month, year, twelveMonths };

  if (tradingDays !== undefined) {
    const trading = [...tradingDays].sort();
    const closed = lastClosedDay ?? (today === undefined ? undefined : lastOnOrBefore(trading, today));
    const closedTrading = closed === undefined ? undefined : lastOnOrBefore(trading, closed);
    const beforeClosed = closedTrading === undefined ? undefined : lastBefore(trading, closedTrading);
    if (beforeClosed === undefined || closedTrading === undefined) {
      result.today = null;
    } else {
      const allowed = new Set(trading);
      result.today = period(
        lastOnOrBefore(sorted, beforeClosed, allowed),
        lastOnOrBefore(sorted, closedTrading, allowed),
      );
    }
  }

  return result;
}

/** Keep the day of the month when possible, otherwise use the last day. */
export function monthsBefore(day: string, count: number) {
  const date = new Date(day);
  const target = date.getUTCMonth() - count;
  const last = new Date(Date.UTC(date.getUTCFullYear(), target + 1, 0));
  date.setUTCMonth(target, Math.min(date.getUTCDate(), last.getUTCDate()));
  return date.toISOString().slice(0, 10);
}
