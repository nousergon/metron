import { column, common, figure, ratio, sum, sumFigure, zeroCost } from '../figures.ts';

export const price = column('price', 'Price', 'dollars', (row) => row.price, {
  aggregate: (rows, _, sameSymbol) => (sameSymbol ? { price: common(rows, (row) => row.price) } : {}),
});
export const gains = [
  column('gain', 'Gain ($)', 'signed dollars', (row) => row.gain, {
    aggregate: (rows) => ({ gain: sumFigure(rows, 'gain', 'No usable gain sum.') }),
  }),
  column('gain-percent', 'Gain (%)', 'percent', (row) => row.share, {
    phone: true,
    aggregate(rows) {
      const { amount, partial } = sum(rows, 'gain');
      // Only measured gains contribute to the cost basis.
      const basis = rows.reduce(
        (total, row) => total + (typeof row.gain === 'number' && typeof row.cost === 'number' ? row.cost : 0),
        0,
      );
      const reason = amount !== null && basis === 0 ? zeroCost : 'Gain or its cost basis unavailable.';
      return { share: figure(ratio(amount, basis), reason, partial) };
    },
  }),
];

export default {
  name: 'Position',
  columns: [
    column('shares', 'Shares', 'number', (row) => row.shares, {
      aggregate: (rows) =>
        rows.some((row) => row.shares !== undefined)
          ? { shares: sumFigure(rows, 'shares', 'Shares unavailable.') }
          : {},
    }),
    column('average', 'Average cost', 'dollars', ({ cost, shares }) =>
      shares === undefined ? undefined : figure(ratio(cost, shares), 'Cost or shares unavailable, or shares are zero.'),
    ),
    column('cost', 'Cost', 'dollars', (row) => row.cost, {
      aggregate: (rows) => ({ cost: sumFigure(rows, 'cost', 'No usable cost sum.') }),
    }),
    price,
    column('weight', 'Share of total (%)', 'percent', (row) => row.weight, { phone: true }),
    ...gains,
  ],
};
