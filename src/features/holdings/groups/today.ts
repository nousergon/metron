import { column, common, figure, ratio, sum, sumFigure } from '../figures.ts';
import { gains, price } from './position.ts';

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

export default {
  name: 'Today',
  columns: [
    price,
    day,
    dayPercent,
    column('overnight', 'Before open (%)', 'percent', (row) => row.overnight, {
      aggregate: (rows, _, sameSymbol) => (sameSymbol ? { overnight: common(rows, (row) => row.overnight) } : {}),
    }),
    column('since-open', 'Since open (%)', 'percent', (row) => row.sinceOpen, {
      aggregate: (rows, _, sameSymbol) => (sameSymbol ? { sinceOpen: common(rows, (row) => row.sinceOpen) } : {}),
    }),
    ...gains,
  ],
};
