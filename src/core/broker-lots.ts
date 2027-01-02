import type { Statement } from '../data/statement.ts';
import { type ClosedLot, lots, type OpenLot, term } from './lots.ts';
import type { Transaction } from './transactions.ts';

type Open = OpenLot & { currency: string };
export type Closed = Omit<ClosedLot, 'closed' | 'proceeds'> & { closed: string | null; proceeds: number | null };
type Shares = { symbol: string; quantity: number };
export type AccountLots = {
  from: 'broker' | 'transactions';
  open: Open[];
  closed: Closed[];
  unexplained: Shares[];
  /** The symbols of which more was sold than the transactions explain. They have neither open nor closed lots. */
  incomplete: { symbol: string }[];
};
/** All that the lots of an account depend on. */
type Input = Pick<Statement, 'holdings' | 'openLots' | 'closedLots'> & {
  account: { id: string };
  transactions: readonly Transaction[];
};

function brokerLots({ account: { id: account }, openLots, closedLots }: Input) {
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
  return { open, closed, incomplete: [] };
}

function transactionLots({ account: { id: account }, transactions, holdings }: Input) {
  const result = lots(transactions.map((one) => ({ ...one, account })));
  const currencies = new Map<string, string>();
  for (const one of transactions) {
    if (one.kind === 'buy' || one.kind === 'reinvest' || one.kind === 'transfer-in') {
      currencies.set(one.symbol, one.currency);
    }
  }
  for (const row of holdings.rows) currencies.set(row.symbol, row.currency);
  const open = result.open.map((lot) => ({ ...lot, currency: currencies.get(lot.symbol) ?? 'USD' }));
  return { open, closed: result.closed, incomplete: result.incomplete };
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

export function fromStatement(statement: Input): AccountLots {
  const broker = statement.openLots.complete;
  const { open, closed, incomplete } = broker ? brokerLots(statement) : transactionLots(statement);
  const unexplained = reconcile(statement.holdings, open, closed);
  return {
    from: broker ? 'broker' : 'transactions',
    open: open.filter((lot) => lot.quantity !== 0),
    closed,
    unexplained,
    incomplete,
  };
}
