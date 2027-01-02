import type { Transaction } from '../core/transactions.ts';
import { own } from '../core/values.ts';
import type { StoredAccount } from '../store/portfolio.ts';

const trades: readonly string[] = ['buy', 'reinvest', 'sell', 'transfer-in', 'transfer-out'];

/**
 * Names a listing that the market's files don't have, such as `ZQC/USD` if they hold ZQC in another currency. It is a
 * stock of its own then, without a price, so no calculation can value it, add it up or split it with the other one.
 * `currencies` says which listing of a symbol the files have. One that they don't know is taken for the one in dollars.
 */
export function nameListings(
  { statement, ...stored }: StoredAccount,
  currencies: Readonly<Record<string, string | undefined>>,
): StoredAccount {
  if (!statement) return { ...stored, statement };
  const { holdings, openLots, closedLots, transactions } = statement;

  // A symbol that ends like a name given here gets one too, so no two stocks share a name. No file's name has a slash.
  function name(symbol: string, listing?: string) {
    const file = own(currencies, symbol) ?? 'USD';
    const other = listing !== undefined && listing !== file;
    return other || /\/([A-Z]{3}|mixed)$/.test(symbol) ? `${symbol}/${listing ?? file}` : symbol;
  }
  const named = <Row extends { symbol: string; currency: string }>(row: Row) => ({
    ...row,
    symbol: name(row.symbol, row.currency),
  });

  /** The currencies in which the account has held each symbol. */
  const listings = new Map<string, Set<string>>();
  const traded = transactions.flatMap((one) => (trades.includes(one.kind) && 'symbol' in one ? [one] : []));
  for (const { symbol, currency } of [...holdings.rows, ...openLots.rows, ...closedLots, ...traded]) {
    if (symbol) listings.set(symbol, (listings.get(symbol) ?? new Set()).add(currency));
  }

  /** A stock can pay in another currency than its own, so a dividend's says something only if there is a choice. */
  function inStatement<Row extends Transaction>(one: Row): Row {
    if (!('symbol' in one) || one.symbol === undefined) return one;
    const held = listings.get(one.symbol);
    const [first] = held ?? [];
    return { ...one, symbol: name(one.symbol, held?.has(one.currency) ? one.currency : first) };
  }

  /**
   * The shares of an evening don't say their currency. Where an account has had two listings of a symbol, the evenings
   * and what counts on them keep the two together as one stock without a price: its moves still add up.
   */
  function inEvenings(symbol: string) {
    const held = listings.get(symbol);
    const [first] = held ?? [];
    return name(symbol, held && held.size > 1 ? 'mixed' : first);
  }

  return {
    ...stored,
    statement: {
      ...statement,
      holdings: { ...holdings, rows: holdings.rows.map(named) },
      openLots: { ...openLots, rows: openLots.rows.map(named) },
      closedLots: closedLots.map(named),
      transactions: transactions.map(inStatement),
    },
    counted: stored.counted.map((one) =>
      'symbol' in one && one.symbol !== undefined ? { ...one, symbol: inEvenings(one.symbol) } : one,
    ),
    evenings: stored.evenings.map(({ shares, ...evening }) => ({
      ...evening,
      shares:
        shares && Object.fromEntries(Object.entries(shares).map(([symbol, count]) => [inEvenings(symbol), count])),
    })),
  };
}
