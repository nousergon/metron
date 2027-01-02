import { dayReturn, indexLine, type LinePoint, type PriceRow } from '../core/growth.ts';
import type { Period } from '../core/periods.ts';
import { isDay } from './positions.ts';

/** How a fund did from one evening to another, with dividends, or null if a day of trading in between lacks a close. */
export function betweenEvenings(index: readonly PriceRow[], calendar: readonly string[]) {
  const tradingDays = calendar.toSorted();
  const calendarEnd = tradingDays.every((day) => isDay(day)) ? tradingDays.at(-1) : undefined;
  return ({ from, to }: Period, days: readonly string[] = [from, to]) => {
    // Use the preceding close on a non-trading evening, but not past the calendar's coverage.
    const opening = tradingDays.findLast((day) => day <= from);
    if (!opening || !calendarEnd || calendarEnd < to) return null;
    const missing = new Set(tradingDays.filter((day) => day >= opening && day <= to));
    const rows = index.filter(({ day }) => day >= opening && day <= to);
    for (const { day, close } of rows) {
      if (!missing.delete(day) || !Number.isFinite(close) || close <= 0) return null;
    }
    if (missing.size) return null;
    let line: LinePoint[];
    try {
      line = indexLine({ index: rows, days }).line;
    } catch {
      // A broken price adjustment rules out the fund, but the account is still measurable.
      return null;
    }
    const closeOf = (evening: string) => {
      const day = tradingDays.findLast((one) => one <= evening);
      return rows.find((one) => one.day === day);
    };
    const [openingRow, closingRow] = [closeOf(from), closeOf(to)];
    const first = line[0]?.value;
    const last = line.at(-1)?.value;
    if (!openingRow || !closingRow || first == null || last == null || !Number.isFinite(last)) return null;
    return {
      line,
      /** The closes that count for the two evenings. Both are the same one if no day of trading lies between. */
      opening: { day: openingRow.day, close: openingRow.close },
      closing: { day: closingRow.day, close: closingRow.close },
      first,
      last,
      change: dayReturn(
        [
          { day: from, close: first },
          { day: to, close: last },
        ],
        1,
        false,
      ),
    };
  };
}
