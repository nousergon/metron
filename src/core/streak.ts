export type DayResult = 'clean' | 'different' | 'not compared';

/** How many days in a row, back from the newest, are clean. Both programs ran side by side on them. */
export function streak(tradingDays: readonly string[], resultOf: (day: string) => DayResult) {
  const newest = tradingDays.at(-1);
  // The newest evening may not be over yet. Every other day without a comparison was missed.
  const waiting = newest !== undefined && resultOf(newest) === 'not compared';
  const end = tradingDays.length - (waiting ? 1 : 0);
  let first = end;
  let stoppedBy: Exclude<DayResult, 'clean'> | 'start' = 'start';
  for (; first > 0; first--) {
    const result = resultOf(tradingDays[first - 1] as string);
    if (result === 'clean') continue;
    stoppedBy = result;
    break;
  }
  const days = end - first;
  const month = (i: number) => tradingDays[i]?.slice(0, 7);
  // Only the next day of trading shows that a day was the last one of its month.
  const monthEnd = tradingDays.some((_, i) => i >= first && i < end && month(i + 1) && month(i) !== month(i + 1));
  return {
    days,
    from: days ? (tradingDays[first] as string) : null,
    to: days ? (tradingDays[end - 1] as string) : null,
    monthEnd,
    reached: days >= 10 && monthEnd,
    stoppedBy,
    waiting,
  };
}
