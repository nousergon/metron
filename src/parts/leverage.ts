import { reported } from './valuation.ts';

const leverage = reported('leverage');

export default {
  name: 'Leverage',
  columns: [
    leverage('cash', 'Cash', 'compact', true),
    leverage('debt', 'Debt', 'compact', true),
    leverage('netDebt', 'Net debt', 'compact'),
    leverage('debtToEquity', 'Debt/equity', 'ratio'),
    leverage('netDebtToEbitda', 'Net debt/EBITDA', 'ratio'),
    leverage('currentRatio', 'Current ratio', 'ratio'),
    leverage('quickRatio', 'Quick ratio', 'ratio'),
  ],
};
