import type { trading } from '../core/trading.ts';
import { type Column, column, figure } from './figures.ts';

export function atClose(
  key: keyof ReturnType<typeof trading>,
  title: string,
  format: Column['format'] = 'percent',
  phone = false,
) {
  return column(
    key,
    title,
    format,
    ({ trading }) => trading && figure(trading[key], 'Insufficient history or undefined comparison.'),
    { phone },
  );
}

export const dividendYield = atClose('dividendYield', 'Dividend yield');

export default {
  name: 'Trading',
  atClose: true,
  columns: [
    atClose('against50', 'Against 50-day mean', 'percent', true),
    atClose('against200', 'Against 200-day mean', 'percent', true),
    atClose('rangeLow', 'Year low', 'two digits'),
    atClose('rangeHigh', 'Year high', 'two digits'),
    atClose('inRange', 'Place in range'),
    atClose('volume', 'Volume', 'number'),
    atClose('volumeAgainst20', 'Volume against 20-day mean'),
    atClose('momentum20', 'Momentum (20 days)'),
    atClose('rsi', 'RSI (14 days)', 'two digits'),
    atClose('macd', 'MACD', 'two digits'),
    atClose('beta', 'Beta vs SPY', 'two digits'),
  ],
};
