import { reported } from './valuation.ts';

const accounting = reported('accounting');

export default {
  name: 'Accounting',
  columns: [
    accounting('revenue', 'Revenue', 'compact', true),
    accounting('revenueGrowth', 'Revenue growth', 'percent', true),
    accounting('epsGrowth', 'EPS growth', 'percent'),
    accounting('grossMargin', 'Gross margin', 'percent'),
    accounting('operatingMargin', 'Operating margin', 'percent'),
    accounting('returnOnEquity', 'Return on equity', 'percent'),
    accounting('returnOnAssets', 'Return on assets', 'percent'),
    accounting('freeCashFlow', 'Free cash flow', 'compact'),
  ],
};
