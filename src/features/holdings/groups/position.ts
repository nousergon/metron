import { type Column, figure, ratio, sum, sumFigure, zeroCost } from '../calculate.ts';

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
      return {
        gain: figure(amount, 'No usable gain sum.', partial),
        share: figure(ratio(amount, basis), reason, partial),
      };
    },
  },
  { key: 'gain-percent', title: 'Gain (%)', format: 'percent', phone: true, get: (row) => row.share },
];

export default {
  name: 'Position',
  columns: [
    {
      key: 'shares',
      title: 'Shares',
      format: 'number',
      get: (row) => row.shares,
      aggregate: (rows) =>
        rows.some((row) => row.shares !== undefined)
          ? { shares: sumFigure(rows, 'shares', 'Shares unavailable.') }
          : {},
    },
    {
      key: 'average',
      title: 'Average cost',
      format: 'dollars',
      get: ({ cost, shares }) =>
        shares === undefined
          ? undefined
          : figure(ratio(cost, shares), 'Cost or shares unavailable, or shares are zero.'),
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
