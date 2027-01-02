import { atClose } from './trading.ts';

export default {
  name: 'Returns',
  atClose: true,
  columns: [
    atClose('returnToday', 'Today', 'percent', true),
    atClose('returnMonth', 'This month'),
    atClose('returnYear', 'This year', 'percent', true),
    atClose('returnTwelveMonths', 'Twelve months', 'percent', true),
    atClose('dividendYield', 'Dividend yield'),
  ],
};
