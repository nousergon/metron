/** A line that starts at 100, for an account and for an index, so that they can be drawn together. */

export type PriceRow = {
  day: string;
  close: number;
  dividend?: number | null;
  split?: number | null;
  spin_off?: number | null;
};

export type AccountDay = {
  day: string;
  return: number | null;
};

export type AccountLineInput = {
  start: string;
  days: readonly AccountDay[];
};

export type IndexLineInput = {
  index: readonly PriceRow[];
  days: readonly string[];
};

export type LinePoint = {
  day: string;
  value: number | null;
};

export function dayReturn(rows: readonly PriceRow[], i: number, dividends: boolean): number | null {
  const row = rows[i];
  const previous = rows[i - 1]?.close;
  if (!row) return null;
  const split = row.split ?? 1;
  const spin = row.spin_off ?? 1;
  if (!previous || previous <= 0 || row.close <= 0 || split <= 0 || spin <= 0) return null;
  const dividend = dividends ? (row.dividend ?? 0) : 0;
  const change = ((row.close + dividend) * split * spin) / previous - 1;
  return Number.isFinite(change) ? change : null;
}

/** One return per row after the first. A bad close also rules out using it as the next day's base. */
export function dayReturns(
  { rows }: { rows: readonly PriceRow[] },
  { dividends }: { dividends: boolean },
): (number | null)[] {
  return rows.slice(1).map((_, i) => dayReturn(rows, i + 1, dividends));
}

/** An account's line: 100 on the start day, then each day's return. */
export function accountLine({ start, days }: AccountLineInput): { line: LinePoint[] } {
  if (days.length === 0) return { line: [] };
  const line: LinePoint[] = [{ day: start, value: 100 }];
  let value = 100;
  for (const day of days) {
    if (day.return === null) throw new Error(`Missing return for ${day.day}`);
    value *= 1 + day.return;
    line.push({ day: day.day, value });
  }
  return { line };
}

function lastRowOnOrBefore(rows: readonly PriceRow[], day: string): number {
  let low = 0;
  let high = rows.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const row = rows[middle];
    if (row && row.day <= day) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

/** The rows with a price, each with the dividends and splits of the days before it that have none. */
function withPrice(rows: readonly PriceRow[]): PriceRow[] {
  const priced: PriceRow[] = [];
  let shares = 1;
  let dividends = 0;
  for (const row of rows) {
    const more = (row.split ?? 1) * (row.spin_off ?? 1);
    shares *= more;
    dividends = dividends / more + (row.dividend ?? 0);
    if (!(row.close > 0)) continue;
    priced.push({ day: row.day, close: row.close, split: shares, dividend: dividends });
    shares = 1;
    dividends = 0;
  }
  return priced;
}

/** An index's line, with dividends, from 100 on its first asked day that has a close. */
export function indexLine({ index, days }: IndexLineInput): { line: LinePoint[] } {
  if (days.length === 0) return { line: [] };
  const rows = withPrice(index.toSorted((a, b) => a.day.localeCompare(b.day)));
  const changes = dayReturns({ rows }, { dividends: true });
  const line: LinePoint[] = [];
  let value: number | null = null;
  let previousRow = -1;

  for (const day of days) {
    const row = lastRowOnOrBefore(rows, day);
    if (row < 0) {
      line.push({ day, value: null });
      continue;
    }
    if (value === null) {
      value = 100;
      previousRow = row;
    } else {
      for (let i = previousRow; i < row; i++) {
        const change = changes[i];
        if (change === null || change === undefined) throw new Error(`Missing return before ${day}`);
        value *= 1 + change;
      }
      previousRow = row;
    }
    line.push({ day, value });
  }
  return { line };
}
