import { column, common, figure, ratio, sum, sumFigure } from './figures.ts';
import { gains, held, price } from './position.ts';

export const day = column('day', 'Day ($)', 'signed dollars', (row) => row.dayChange, {
  aggregate: (rows) => ({ dayChange: sumFigure(rows, 'dayChange', 'Day change unavailable.') }),
});
export const dayPercent = column('day-percent', 'Day (%)', 'percent', (row) => row.dayShare, {
  phone: true,
  aggregate(rows, previous, sameSymbol) {
    if (sameSymbol) return { dayShare: common(rows, (row) => row.dayShare) };
    const { amount, partial } = sum(rows, 'dayChange');
    return { dayShare: figure(ratio(amount, previous), 'Day change or previous value unavailable.', partial) };
  },
});

/** A part of the day's change, in dollars and in percent. In percent, a sum is a share of the holdings that have it. */
function part(
  key: string,
  name: string,
  inDollars: 'overnightDollars' | 'sinceOpenDollars',
  inPercent: 'overnight' | 'sinceOpen',
  unavailable: string,
) {
  return [
    column(`${key}-dollars`, `${name} ($)`, 'signed dollars', (row) => row[inDollars], {
      aggregate: (rows) => ({ [inDollars]: sumFigure(rows, inDollars, unavailable) }),
    }),
    column(key, `${name} (%)`, 'percent', (row) => row[inPercent], {
      aggregate(rows, _, sameSymbol) {
        if (sameSymbol) return { [inPercent]: common(rows, (row) => row[inPercent]) };
        const { amount, partial } = sum(rows, inDollars);
        const before = rows.reduce((total, row) => total + (row.before ?? 0), 0);
        return { [inPercent]: figure(ratio(amount, before), unavailable, partial) };
      },
    }),
  ];
}

export default {
  name: 'Today',
  columns: [
    price,
    day,
    dayPercent,
    ...part('overnight', 'Before open', 'overnightDollars', 'overnight', 'Change before opening unavailable.'),
    ...part('since-open', 'Since open', 'sinceOpenDollars', 'sinceOpen', 'Change since opening unavailable.'),
    ...gains,
    ...held,
  ],
};
