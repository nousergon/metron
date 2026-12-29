/** Round ticks that enclose the data, or an error if no finite scale can do so. */
export function marks(lowest: number, highest: number): number[] {
  if (!Number.isFinite(lowest) || !Number.isFinite(highest) || lowest > highest) throw new RangeError('Invalid scale');

  // Divide before subtracting only if the span overflows; close and subnormal values need the full precision.
  const span = highest - lowest;
  const target =
    (Number.isFinite(span) ? span / 4 : highest / 4 - lowest / 4) || (lowest === highest ? Math.abs(lowest) / 20 : 0);
  const first = target ? Math.floor(Math.log10(target)) : lowest === 0 && highest === 0 ? 0 : -324;
  for (let exponent = Math.max(-324, first); exponent <= 308; exponent++) {
    for (const multiple of [1, 2, 5]) {
      // Estimate the starting tick without dividing by a rounded subnormal step.
      const base = Math.max(exponent, -300);
      const index = Math.floor(lowest / 10 ** base / (multiple * 10 ** (exponent - base)));
      if (!Number.isSafeInteger(index) || Math.abs(index * multiple) > Number.MAX_SAFE_INTEGER / 4) continue;
      // Parse whole decimal ticks rather than accumulating floating point additions.
      const ticks = Array.from({ length: 10 }, (_, i) => Number(`${(index + i - 2) * multiple}e${exponent}`));
      const start = ticks.findLastIndex((tick) => tick <= lowest);
      const end = ticks.findIndex((tick, i) => i >= start && tick >= highest);
      if (start < 0 || end < 0) continue;
      const count = Math.max(3, end - start + 1);
      const preferred = start - Math.floor((count - (end - start + 1)) / 2);
      for (const left of new Set([preferred, start, end - count + 1])) {
        if (count > 6 || left < 0) continue;
        const chosen = ticks.slice(left, left + count);
        if (
          chosen.length === count &&
          chosen.every((tick, i) => Number.isFinite(tick) && tick > (chosen[i - 1] ?? -Infinity))
        ) {
          return chosen;
        }
      }
    }
  }
  throw new RangeError('No finite round scale');
}

/** Fractional row in a descending set of ticks. Interpolate locally so the full span need not fit in a number. */
export function valueRow(ticks: readonly number[], value: number): number {
  for (let i = 1; i < ticks.length; i++) {
    const upper = ticks[i - 1];
    const lower = ticks[i];
    if (upper !== undefined && lower !== undefined && value >= lower && value <= upper) {
      return i - 1 + (upper - value) / (upper - lower);
    }
  }
  throw new RangeError('Value outside chart scale');
}

export type Point = { day: string; value: number | null };

/** Validate once, before either the drawing or the table sees a point. */
export function datedPoints(points: readonly Point[]) {
  const seen = new Set<string>();
  return points
    .map(({ day, value }) => {
      const time = Date.parse(day);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
        !Number.isFinite(time) ||
        new Date(time).toISOString().slice(0, 10) !== day
      ) {
        throw new RangeError('Invalid chart day');
      }
      if (seen.has(day)) throw new RangeError('Repeated chart day');
      if (value !== null && !Number.isFinite(value)) throw new RangeError('Invalid chart value');
      seen.add(day);
      return { day, time, value };
    })
    .sort((a, b) => a.time - b.time);
}

type DatedPoint = ReturnType<typeof datedPoints>[number];

/** SVG strokes and isolated dots. A null ends a run, even between consecutive days. */
export function linePath(points: readonly DatedPoint[], x: (time: number) => number, y: (value: number) => number) {
  let stroke = '';
  let dots = '';
  let pending = '';
  let joined = false;
  let end: { x: number; y: number } | undefined;
  for (const { time, value } of points) {
    if (value === null) {
      if (pending) dots += `${pending}h0`;
      pending = '';
      joined = false;
      continue;
    }
    end = { x: x(time), y: y(value) };
    const pair = `${end.x} ${end.y}`;
    if (joined || pending) {
      stroke += pending ? `${pending}L${pair}` : ` ${pair}`;
      pending = '';
      joined = true;
    } else {
      pending = `M${pair}`;
    }
  }
  if (pending) dots += `${pending}h0`;
  return { stroke, dots, end };
}

const DAY = 86_400_000;
const monthName = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' });

export function dayPosition(first: number, last: number, time: number): number {
  return first === last ? 0.5 : (time - first) / (last - first);
}

/** Calendar labels start on UTC days (or the first of each month), never at equally spaced sample indices. */
export function dayMarks(first: number, last: number) {
  const span = last - first;
  const monthly = span > 45 * DAY;
  const labels: { at: number; label: string }[] = [];
  const date = new Date(first);
  if (monthly) {
    date.setUTCDate(1);
    if (+date < first) date.setUTCMonth(date.getUTCMonth() + 1);
  }
  while (+date <= last) {
    labels.push({
      at: dayPosition(first, last, +date),
      label: monthly ? monthName.format(date) : date.toISOString().slice(5, 10),
    });
    if (monthly) date.setUTCMonth(date.getUTCMonth() + 1);
    else date.setUTCDate(date.getUTCDate() + 1);
  }

  // All labels are centered, including at the edges. Try every second, third, etc.
  const gap = monthly ? 1 / 5 : 1 / 3;
  for (let stride = 1; ; stride++) {
    const selected: typeof labels = [];
    for (let i = 0; i < labels.length; i += stride) {
      const label = labels[i];
      if (!label) break;
      const previous = selected.at(-1);
      if (previous && label.at - previous.at < gap) break;
      selected.push(label);
    }
    if (selected.length === Math.ceil(labels.length / stride)) return selected;
  }
}
