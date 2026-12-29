import type { Figure } from '../../../parts/table.tsx';
import type { Column, Row } from '../calculate.ts';

export const zeroCost = 'Cost is zero.';

export function figure(value: number | null | undefined, unavailable: string, partial?: string): Figure {
  if (value == null || !Number.isFinite(value)) {
    return { value: null, reason: partial ? `${unavailable} ${partial}` : unavailable };
  }
  return partial ? { value, reason: partial } : value;
}

type Metric = 'value' | 'gain' | 'cost' | 'dayChange' | 'shares';

export function sum(rows: readonly Row[], metric: Metric) {
  let amount: number | null = null;
  const missing: string[] = [];
  for (const row of rows) {
    const value = row[metric];
    if (typeof value === 'number') amount = (amount ?? 0) + value;
    else if (value !== undefined) missing.push(row.name);
  }
  return { amount, partial: missing.length ? `Omitted: ${missing.join(', ')}.` : undefined };
}

export function sumFigure(rows: Row[], metric: Metric, unavailable: string) {
  const { amount, partial } = sum(rows, metric);
  return figure(amount, unavailable, partial);
}

export function ratio(amount: Figure | undefined | null, basis: Figure | null, reason: string, partial?: string) {
  const value = typeof amount === 'number' ? amount : amount?.value;
  return figure(
    value != null && typeof basis === 'number' && basis !== 0 ? value / basis : null,
    reason,
    amount && typeof amount === 'object' ? amount.reason : partial,
  );
}

export const price: Column = { key: 'price', title: 'Price', format: 'dollars', get: (row) => row.price };
export const gains: Column[] = [
  {
    key: 'gain',
    title: 'Gain ($)',
    format: 'signed dollars',
    get: (row) => row.gain,
    aggregate(rows) {
      const { amount, partial } = sum(rows, 'gain');
      // Only measured gains contribute to the cost basis.
      const basis = rows.reduce(
        (sum, row) => sum + (typeof row.gain === 'number' && typeof row.cost === 'number' ? row.cost : 0),
        0,
      );
      const reason = amount !== null && !basis ? zeroCost : 'Gain or its cost basis unavailable.';
      return { gain: figure(amount, 'No usable gain sum.', partial), share: ratio(amount, basis, reason, partial) };
    },
  },
  { key: 'gain-percent', title: 'Gain (%)', format: 'percent', phone: true, get: (row) => row.share },
];

export default {
  name: 'Position',
  columns: [
    { key: 'shares', title: 'Shares', format: 'number', get: (row) => row.shares },
    {
      key: 'average',
      title: 'Average cost',
      format: 'dollars',
      get: ({ cost, shares }) =>
        shares === undefined
          ? undefined
          : ratio(typeof cost === 'number' ? cost : null, shares, 'Cost or shares unavailable.'),
    },
    {
      key: 'cost',
      title: 'Cost',
      format: 'dollars',
      get: (row) => row.cost,
      aggregate: (rows) => ({ cost: sumFigure(rows, 'cost', 'No usable cost sum.') }),
    },
    price,
    { key: 'weight', title: 'Share of total (%)', format: 'percent', phone: true, get: (row) => row.weight },
    ...gains,
  ] satisfies Column[],
};
