/** The arithmetic behind a chart: round marks, line paths, dates and labels. */

export type Point = {
  day: string;
  value: number | null;
};

export type Format = 'percent' | 'dollars' | 'plain';

export type DayMark = {
  day: string;
  label: string;
  x: number;
};

const DAY_MS = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function clean(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function niceStep(raw: number): { step: number; decimals: number } {
  const exponent = Math.floor(Math.log10(raw));
  const power = 10 ** exponent;
  const fraction = raw / power;
  const mantissa = fraction <= 1 + 1e-12 ? 1 : fraction <= 2 + 1e-12 ? 2 : fraction <= 5 + 1e-12 ? 5 : 10;
  const stepExponent = mantissa === 10 ? exponent + 1 : exponent;
  return {
    step: mantissa * power,
    decimals: Math.max(0, -stepExponent),
  };
}

function roundMarks(low: number, high: number): number[] {
  const { step, decimals } = niceStep((high - low) / 4);
  const quotient = (value: number) => {
    const raw = value / step;
    const rounded = Math.round(raw);
    const tolerance = Math.min(1e-6, Number.EPSILON * 16 * Math.max(1, Math.abs(raw)));
    return Math.abs(raw - rounded) < tolerance ? rounded : raw;
  };
  const first = Math.floor(quotient(low));
  const last = Math.ceil(quotient(high));
  const count = last - first;
  const result: number[] = [];
  for (let offset = 0; offset <= count; offset++) {
    const value = (first + offset) * step;
    result.push(clean(decimals === 0 ? Math.round(value) : Number(value.toFixed(decimals))));
  }
  return result;
}

/** Round marks, 1, 2 or 5 times a power of ten apart, covering both ends. */
export function marks(lowest: number, highest: number): number[] {
  if (!Number.isFinite(lowest) || !Number.isFinite(highest)) return [];
  const low = Math.min(lowest, highest);
  const high = Math.max(lowest, highest);
  const result = high === low ? [] : roundMarks(low, high);
  if (result.length >= 3 && result.length <= 6) return result;
  const size = Math.max(Math.abs(low), Math.abs(high), high - low, 1e-12);
  const power = 10 ** Math.floor(Math.log10(size));
  const middle = (low + high) / 2;
  const expanded = roundMarks(middle - power, middle + power);
  return expanded.length >= 3 && expanded.length <= 6 ? expanded : [middle - power, middle, middle + power];
}

/** A day's place from 0 to 1 by the calendar, so a weekend is wider than a night. */
export function dayPosition(day: string, first: string, last: string): number {
  const start = Date.parse(`${first}T00:00:00Z`);
  const end = Date.parse(`${last}T00:00:00Z`);
  const at = Date.parse(`${day}T00:00:00Z`);
  if (end === start) return 0.5;
  return (at - start) / (end - start);
}

function coordinate(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return clean(rounded);
}

/**
 * The SVG path of one line. A null is a gap, and a lone point between gaps is a zero-length
 * segment, which draws as a round dot.
 */
export function linePath(
  points: readonly Point[],
  x: ((day: string) => number) | { x: (day: string) => number; y: (value: number) => number },
  maybeY?: (value: number) => number,
): string {
  const scaleX = typeof x === 'function' ? x : x.x;
  const scaleY = typeof x === 'function' ? maybeY : x.y;
  if (scaleY === undefined) throw new Error('linePath needs x and y');
  const parts: string[] = [];
  let run: string[] = [];

  const flush = () => {
    if (run.length === 0) return;
    const first = run[0] as string;
    if (run.length === 1) {
      parts.push(`M${first} L${first}`);
    } else {
      parts.push(`M${run.join(' L')}`);
    }
    run = [];
  };

  for (const point of points) {
    if (point.value === null || !Number.isFinite(point.value)) {
      flush();
      continue;
    }
    const px = coordinate(scaleX(point.day));
    const py = coordinate(scaleY(point.value));
    run.push(`${px} ${py}`);
  }
  flush();
  return parts.join(' ');
}

export const path = linePath;

/** Moves names at the side apart so that no two cover each other. */
export function labelPositions(wanted: readonly number[], minGap: number, top: number, bottom: number): number[] {
  if (wanted.length === 0) return [];
  const items = wanted.map((y, index) => ({
    y: Math.min(bottom, Math.max(top, y)),
    index,
  }));
  items.sort((a, b) => a.y - b.y || a.index - b.index);
  const room = (items.length - 1) * minGap;
  if (room > bottom - top) {
    const step = items.length === 1 ? 0 : (bottom - top) / (items.length - 1);
    for (const [order, item] of items.entries()) item.y = top + step * order;
  } else {
    for (let i = 1; i < items.length; i++) {
      const previous = items[i - 1] as { y: number };
      const current = items[i] as { y: number };
      current.y = Math.max(current.y, previous.y + minGap);
    }
    const last = items.at(-1) as { y: number };
    if (last.y > bottom) {
      last.y = bottom;
      for (let i = items.length - 2; i >= 0; i--) {
        const next = items[i + 1] as { y: number };
        const current = items[i] as { y: number };
        current.y = Math.min(current.y, next.y - minGap);
      }
      const first = items[0] as { y: number };
      if (first.y < top) {
        const shift = top - first.y;
        for (const item of items) item.y += shift;
      }
    }
  }
  const result = new Array<number>(wanted.length);
  for (const item of items) result[item.index] = item.y;
  return result;
}

export const spreadLabels = labelPositions;

function monthName(day: string): string {
  return MONTHS[Number(day.slice(5, 7)) - 1] ?? '';
}

function dayName(day: string): string {
  return String(Number(day.slice(8, 10)));
}

function monthStarts(first: string, last: string): string[] {
  const starts: string[] = [];
  let year = Number(first.slice(0, 4));
  let month = Number(first.slice(5, 7));
  for (;;) {
    const day = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`;
    if (day > last) break;
    if (day >= first) starts.push(day);
    month++;
    if (month > 12) {
      month = 1;
      year++;
    }
  }
  return starts;
}

function touches(marks: readonly DayMark[]): boolean {
  for (let i = 1; i < marks.length; i++) {
    const previous = marks[i - 1] as DayMark;
    const current = marks[i] as DayMark;
    const apart = (previous.label.length + current.label.length) * 3.2 + 8;
    if (current.x - previous.x < apart) return true;
  }
  return false;
}

function spaced(candidates: readonly DayMark[]): DayMark[] {
  if (candidates.length < 2) return [...candidates];
  for (let stride = 1; stride <= candidates.length; stride++) {
    const kept = candidates.filter((_, index) => index % stride === 0);
    if (!touches(kept)) return kept;
  }
  return [candidates[0] as DayMark];
}

/** Bottom labels: day numbers for a short span, month names where each month begins for a long one. */
export function dayMarks(days: readonly string[], width: number): DayMark[] {
  const sorted = [...new Set(days)].filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day)).sort();
  const first = sorted[0];
  const last = sorted.at(-1);
  if (first === undefined || last === undefined) return [];
  const span = (Date.parse(`${last}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / DAY_MS;
  if (span > 45) {
    const candidates = monthStarts(first, last).map((day) => ({
      day,
      label: monthName(day),
      x: dayPosition(day, first, last) * width,
    }));
    return spaced(candidates);
  }
  const candidates = sorted.map((day) => ({
    day,
    label: dayName(day),
    x: dayPosition(day, first, last) * width,
  }));
  return spaced(candidates);
}

export const axisMarks = dayMarks;

/** Writes a value as a percent, dollars or a plain number. */
export function formatValue(value: number, format: Format = 'plain'): string {
  if (format === 'percent') {
    return `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(value * 100)}%`;
  }
  if (format === 'dollars') {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      maximumFractionDigits: 2,
    }).format(value);
  }
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(value);
}
