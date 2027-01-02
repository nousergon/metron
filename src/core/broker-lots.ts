import type { Statement } from '../data/statement.ts';
import { type ClosedLot, lots, NOTHING, type OpenLot, term } from './lots.ts';

type Open = OpenLot & { currency: string };
export type Closed = Omit<ClosedLot, 'closed' | 'proceeds'> & { closed: string | null; proceeds: number | null };
type Shares = { symbol: string; quantity: number };
type Result = {
  from: 'broker' | 'transactions';
  open: Open[];
  closed: Closed[];
  unexplained: Shares[];
  incomplete: string[];
};

function totals(rows: Shares[]) {
  const sums = new Map<string, number>();
  for (const { symbol, quantity } of rows) sums.set(symbol, (sums.get(symbol) ?? 0) + quantity);
  return sums;
}

function brokerLots({ account: { id: account }, openLots, closedLots, transactions }: Statement) {
  const open = openLots.rows
    .filter((lot) => lot.quantity !== 0)
    .map((lot) => ({
      ...lot,
      account,
      costPerShare: lot.cost === null ? null : lot.cost / lot.quantity,
    }));
  const closed: Closed[] = [];
  for (const { key, ...lot } of closedLots) {
    if (lot.quantity === 0) continue;
    const gain = lot.cost === null || lot.proceeds === null ? null : lot.proceeds - lot.cost;
    closed.push({ ...lot, account, gain, term: term(lot.acquired, lot.closed) });
  }
  // Equally many shares sold in two currencies may be of two listings.
  const ofListing = <T extends Shares & { currency: string }>(rows: readonly T[]) =>
    totals(rows.map(({ symbol, currency, quantity }) => ({ symbol: JSON.stringify([symbol, currency]), quantity })));
  const sold = ofListing(closedLots);
  const sales = ofListing(transactions.filter((one) => one.kind === 'sell'));
  const incomplete = new Set<string>();
  for (const listing of new Set([...sold.keys(), ...sales.keys()])) {
    if (!sameShares(sold.get(listing) ?? 0, sales.get(listing) ?? 0)) incomplete.add(JSON.parse(listing)[0]);
  }
  // Of what the broker doesn't list at all, nothing may be left.
  const listed = new Set([...open, ...closed].map((one) => one.symbol));
  const own = lots(transactions);
  for (const { symbol } of [...own.open, ...own.incomplete]) if (!listed.has(symbol)) incomplete.add(symbol);
  return { open, closed, incomplete };
}

function transactionLots({ transactions, holdings, openLots, closedLots }: Statement) {
  const result = lots(transactions);
  const currencies = new Map<string, string>();
  for (const one of transactions) {
    if (one.kind === 'buy' || one.kind === 'reinvest' || one.kind === 'transfer-in') {
      currencies.set(one.symbol, one.currency);
    }
  }
  for (const row of holdings.rows) currencies.set(row.symbol, row.currency);
  const open = result.open.map((lot) => ({ ...lot, currency: currencies.get(lot.symbol) ?? 'USD' }));
  const incomplete = new Set(result.incomplete.map((one) => one.symbol));
  for (const lot of openLots.rows) incomplete.add(lot.symbol);
  for (const lot of closedLots) incomplete.add(lot.symbol);
  return { open, closed: result.closed, incomplete };
}

export function sameShares(total: number, shares: number) {
  return Math.max(total, shares) <= Math.min(total, shares) + 0.000001;
}

/** Close missing shares oldest first, without inventing a sale. */
function reconcile(holdings: Statement['holdings'], open: Open[], closed: Closed[]): Shares[] {
  if (!holdings.complete) return [];
  const held = new Map(holdings.rows.map((row) => [row.symbol, row.quantity]));
  const groups = Map.groupBy(open, (lot) => lot.symbol);
  const unexplained: Shares[] = [];
  for (const symbol of new Set([...held.keys(), ...groups.keys()])) {
    const group = groups.get(symbol) ?? [];
    const total = group.reduce((sum, lot) => sum + lot.quantity, 0);
    const shares = held.get(symbol) ?? 0;
    if (sameShares(total, shares)) continue;
    unexplained.push({ symbol, quantity: shares - total });
    let missing = total - shares;
    if (missing <= 0) continue;
    group.sort((a, b) => {
      if (a.acquired === null || b.acquired === null) return Number(a.acquired === null) - Number(b.acquired === null);
      return a.acquired.localeCompare(b.acquired);
    });
    for (const lot of group) {
      if (missing <= 0 && shares !== 0) break;
      const { account, acquired, currency, costPerShare } = lot;
      const quantity = shares === 0 ? lot.quantity : Math.min(missing, lot.quantity);
      const cost = costPerShare === null ? null : quantity * costPerShare;
      closed.push({
        account,
        symbol,
        acquired,
        currency,
        quantity,
        cost,
        closed: null,
        proceeds: null,
        gain: null,
        term: 'unknown',
      });
      lot.quantity -= quantity;
      if (lot.cost !== null && cost !== null) lot.cost -= cost;
      missing -= quantity;
    }
  }
  return unexplained;
}

export function fromStatement(statement: Statement): Result {
  const broker = statement.openLots.complete;
  const { open, closed, incomplete } = broker ? brokerLots(statement) : transactionLots(statement);
  const unexplained = reconcile(statement.holdings, open, closed);
  for (const { symbol } of unexplained) incomplete.add(symbol);
  return {
    from: broker ? 'broker' : 'transactions',
    // Rounding can leave a trace of a lot that is closed.
    open: open.filter((lot) => Math.abs(lot.quantity) >= NOTHING),
    closed,
    unexplained,
    incomplete: [...incomplete].sort(),
  };
}
