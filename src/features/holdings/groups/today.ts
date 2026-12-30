import { type Column, figure, ratio, sum } from '../calculate.ts';
import { gains, price } from './position.ts';

export default {
  name: 'Today',
  columns: [
    price,
    {
      key: 'day',
      title: 'Day ($)',
      format: 'signed dollars',
      get: (row) => row.dayChange,
      aggregate(rows, previous) {
        const { amount, partial } = sum(rows, 'dayChange');
        return {
          dayChange: figure(amount, 'Day change unavailable.', partial),
          dayShare: figure(ratio(amount, previous), 'Day change or previous value unavailable.', partial),
        };
      },
    },
    { key: 'day-percent', title: 'Day (%)', format: 'percent', phone: true, get: (row) => row.dayShare },
    { key: 'overnight', title: 'Before open (%)', format: 'percent', get: (row) => row.overnight },
    { key: 'since-open', title: 'Since open (%)', format: 'percent', get: (row) => row.sinceOpen },
    ...gains,
  ] satisfies Column[],
};
