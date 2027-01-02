/** What a fund with one price a day is worth while the market is open, if it moves like another that has quotes. */

import { isPrice, newestRows, type PriceRow, type QuoteNow } from './prices-now.ts';

type Input = {
  today: string; // The day in New York.
  closes: readonly PriceRow[] | undefined; // Those of the fund, in any order.
  quote: QuoteNow | null | undefined; // That of the one it follows.
};

/**
 * Null unless the quote is one of today that begins where the fund stands: at the day of its newest close. Otherwise a
 * day would be missed or counted twice. There is no opening price, because the fund has none.
 */
export function estimate({ today, closes, quote }: Input) {
  const { newest } = newestRows(closes);
  if (!newest || newest.day >= today) return null;
  if (!quote || quote.suspect || quote.day !== today || quote.previous_day !== newest.day) return null;
  if (!isPrice(quote.last) || !isPrice(quote.previous)) return null;
  const last = newest.close * (quote.last / quote.previous);
  return isPrice(last) ? { last, previous: newest.close, day: today } : null;
}
