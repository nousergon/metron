import { heldSymbols } from '../core/held-symbols.ts';
import type { Db } from '../store/db.ts';

/** What the programs that collect prices need to know of all stored portfolios. */
export async function readHeldSymbols(db: Db) {
  const { rows } = await db.query<{ symbol: string; quantity: number; currency: string }>(
    'select symbol, quantity, currency from holding',
  );
  const { list, leftOut } = heldSymbols(rows);
  // An empty list would stop all prices. Bonds alone need none, but the rate of their currency.
  if (!list.holdings.length && !leftOut) throw new Error('No holdings');
  const symbols = new Set(list.holdings.map((one) => one.yf_symbol)).size;
  return { list, counts: { symbols, currencies: list.currencies.length, leftOut } };
}
