import { column, common, figure, type Row, ratio, sum, sumFigure, zeroCost } from './figures.ts';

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

/** The lots can lack some of the shares, or the day of some. */
function ofLots({ lots, shares }: Row, value: (lots: NonNullable<Row['lots']>) => number) {
  if (shares === undefined) return undefined;
  const covered = ratio(lots?.shares, shares);
  const part =
    covered !== null && covered < 0.995 ? `The lots cover ${(covered * 100).toFixed(1)}% of the shares.` : '';
  return figure(lots && value(lots), 'The day of no purchase is known.', part || undefined);
}

export const held = [
  column('since', 'Held since', 'month', (row) => ofLots(row, ({ oldest }) => Date.parse(oldest)), {
    aggregate(rows, _, sameSymbol) {
      const all = rows.flatMap(({ lots }) => lots ?? []);
      if (!sameSymbol || !all.length) return {};
      const add = (of: 'shares' | 'days') => all.reduce((sum, lots) => sum + lots[of], 0);
      const [oldest = ''] = all.map((lots) => lots.oldest).sort();
      return { lots: { oldest, shares: add('shares'), days: add('days') } };
    },
  }),
  column('age', 'Mean age', 'age', (row) => ofLots(row, ({ days, shares }) => days / shares)),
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
    ...held,
  ],
};
