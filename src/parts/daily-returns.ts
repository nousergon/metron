import { indexLine, type PriceRow } from '../core/growth.ts';

/** The return of each day in dollars, with dividends, or null if any day has no price or no rate. */
export function dailyReturns(rows: readonly PriceRow[], days: readonly string[], rate: (day: string) => number | null) {
  const priced = new Set(rows.flatMap(({ day, close }) => (close > 0 ? [day] : [])));
  if (!days.every((day) => priced.has(day))) return null;
  let line: ReturnType<typeof indexLine>['line'];
  try {
    // Price rows between two of the days, as of another exchange's calendar, still bring their splits and dividends.
    line = indexLine({ index: rows, days }).line;
  } catch {
    return null;
  }
  const values = line.map(({ day, value }) => (value ?? NaN) * (rate(day) ?? NaN));
  const changes = values.slice(1).map((value, i) => value / (values[i] ?? NaN) - 1);
  return changes.every(Number.isFinite) ? changes : null;
}
