/** Which days the market was open, as far as a list of them can know. */

/** Whether a text is a day that the calendar has. */
export function isDay(day: string | undefined): day is string {
  if (!day) return false;
  const time = Date.parse(day);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}

/**
 * Answers from the days of the index file, in any order. A day before the first or after the last of them gives null:
 * nobody knows then whether the market was open.
 */
export function tradingDays(list: readonly string[]) {
  const days = [...new Set(list.filter(isDay))].sort();
  const first = days[0];
  const last = days.at(-1);
  const known = (day: string) => first !== undefined && last !== undefined && isDay(day) && first <= day && day <= last;
  return {
    first,
    last,
    /** The trading day whose close counts on a day: the day itself or the last one before it. */
    of: (day: string): string | null => (known(day) ? (days.findLast((one) => one <= day) ?? null) : null),
    /** The trading days after `from`, up to and including `to`. */
    between: (from: string, to: string): string[] | null =>
      known(from) && known(to) ? days.filter((one) => one > from && one <= to) : null,
  };
}
