import type { Transaction } from '../core/transactions.ts';
import { own } from '../core/values.ts';
import type { StoredAccount } from '../store/portfolio.ts';

type Trade = Extract<Transaction, { kind: 'buy' | 'reinvest' | 'sell' | 'transfer-in' | 'transfer-out' }>;

const arrivals = ['buy', 'reinvest', 'transfer-in'];
const trades = [...arrivals, 'sell', 'transfer-out'];

function isTrade<Row extends Transaction>(one: Row): one is Row & Trade {
  return trades.includes(one.kind);
}

/**
 * Names a listing that the market's files don't have, such as `ZQC USD` if they hold ZQC in another currency. It is a
 * stock of its own then, without a price, so no calculation can value it, add it up or split it with the other one.
 * `currencies` says which listing of a symbol the files have. One that they don't know is taken for the listing in dollars.
 */
export function nameListings(
  { statement, ...stored }: StoredAccount,
  currencies: Readonly<Record<string, string | undefined>>,
): StoredAccount {
  if (!statement) return { ...stored, statement };
  const { holdings, openLots, closedLots, transactions } = statement;
  const positions = [...holdings.rows, ...openLots.rows, ...closedLots];

  function name(symbol: string, currency: string) {
    return currency === (own(currencies, symbol) ?? 'USD') ? symbol : `${symbol} ${currency}`;
  }
  const named = <Row extends { symbol: string; currency: string }>(row: Row) => ({
    ...row,
    symbol: name(row.symbol, row.currency),
  });
  const others = new Set(
    [...positions, ...transactions.filter(isTrade)]
      .filter(({ symbol, currency }) => name(symbol, currency) !== symbol)
      .map(({ symbol }) => symbol),
  );

  /** What the account held on a day. Its shares don't say, and a dividend can be paid in any currency. */
  function held(symbol: string, day: string, dated: readonly Transaction[]) {
    if (!others.has(symbol)) return symbol;
    const moves = dated.filter(isTrade).filter((one) => one.symbol === symbol);
    const last =
      moves.findLast((one) => arrivals.includes(one.kind) && one.date <= day) ??
      moves.find((one) => !arrivals.includes(one.kind)) ??
      positions.find((one) => one.symbol === symbol);
    return last ? name(symbol, last.currency) : symbol;
  }

  const symbols = new Map(
    transactions.flatMap((one) => {
      if (!('symbol' in one) || one.symbol === undefined) return [];
      const { key, symbol, currency, date } = one;
      return [[key, isTrade(one) ? name(symbol, currency) : held(symbol, date, transactions)]];
    }),
  );
  const renamed = <Row extends Transaction & { key: string }>(one: Row): Row => {
    const symbol = symbols.get(one.key);
    return symbol === undefined ? one : { ...one, symbol };
  };

  return {
    ...stored,
    statement: {
      ...statement,
      holdings: { ...holdings, rows: holdings.rows.map(named) },
      openLots: { ...openLots, rows: openLots.rows.map(named) },
      closedLots: closedLots.map(named),
      transactions: transactions.map(renamed),
    },
    counted: stored.counted.map(renamed),
    evenings: stored.evenings.map(({ shares, ...evening }) => ({
      ...evening,
      shares:
        shares &&
        Object.fromEntries(
          Object.entries(shares).map(([symbol, count]) => [held(symbol, evening.day, stored.counted), count]),
        ),
    })),
  };
}
