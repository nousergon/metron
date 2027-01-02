import type { Statement } from '../data/statement.ts';
import { type ClosedLot, lots, type OpenLot, term } from './lots.ts';
import type { Transaction } from './transactions.ts';

export type Closed = Omit<ClosedLot, 'closed' | 'proceeds'> & { closed: string | null; proceeds: number | null };
type Shares = { symbol: string; quantity: number };
export type AccountLots = {
  from: 'broker' | 'transactions';
  open: OpenLot[];
  closed: Closed[];
  unexplained: Shares[];
  /** The symbols with lots that nobody can know, such as where more was sold than the transactions explain. */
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
  return { open, closed };
}

function transactionLots({ account: { id: account }, transactions, holdings }: Input) {
  const result = lots(transactions.map((one) => ({ ...one, account })));
  const held = new Map(holdings.rows.map((row) => [row.symbol, row.currency]));
  // Shares that arrived without a cost have no currency of their own.
  const open = result.open.map((lot) =>
    lot.costPerShare === null ? { ...lot, currency: held.get(lot.symbol) ?? lot.currency } : lot,
  );
  return { ...result, open };
}

export function sameShares(total: number, shares: number) {
  return Math.max(total, shares) <= Math.min(total, shares) + 0.000001;
}

/** Close missing shares oldest first, without inventing a sale. */
function reconcile(holdings: Statement['holdings'], open: OpenLot[], closed: Closed[]): Shares[] {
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

/** The shares of each lot that was sold, by the days of the purchase and of the sale. */
function soldLots(closed: readonly Closed[]) {
  const sold = new Map<string, { symbol: string; quantity: number }>();
  for (const { symbol, acquired, closed: day, quantity } of closed) {
    const key = JSON.stringify([symbol, acquired, day]);
    sold.set(key, { symbol, quantity: (sold.get(key)?.quantity ?? 0) + quantity });
  }
  return sold;
}

/** A broker may list its open lots, the sold ones, both or neither. What it doesn't list comes from the transactions. */
export function fromStatement(statement: Input): AccountLots {
  const broker = brokerLots(statement);
  const own = transactionLots(statement);
  const fromBroker = statement.openLots.complete;
  const open = fromBroker ? broker.open : own.open;
  const sale = (symbol: string, day: string | null) => JSON.stringify([symbol, day]);
  const listed = new Set(broker.closed.map((one) => sale(one.symbol, one.closed)));
  const isListed = (one: Closed) => listed.has(sale(one.symbol, one.closed));
  const closed = [...broker.closed, ...own.closed.filter((one) => !isListed(one))].sort((a, b) =>
    (a.closed ?? '').localeCompare(b.closed ?? ''),
  );
  const unknown = new Set(
    own.incomplete
      .filter(
        ({ symbol }) =>
          !fromBroker ||
          statement.transactions.some(
            (one) => one.kind === 'sell' && one.symbol === symbol && !listed.has(sale(symbol, one.date)),
          ),
      )
      .map(({ symbol }) => symbol),
  );
  if (!fromBroker) {
    // If the broker sold other lots than the oldest, those that are left are others too.
    const theirs = soldLots(broker.closed);
    const ours = soldLots(own.closed.filter(isListed));
    for (const [key, { symbol }] of [...theirs, ...ours]) {
      const same = sameShares(theirs.get(key)?.quantity ?? 0, ours.get(key)?.quantity ?? 0);
      if (!same && open.some((lot) => lot.symbol === symbol)) unknown.add(symbol);
    }
  }
  const unexplained = reconcile(statement.holdings, open, closed);
  return {
    from: fromBroker ? 'broker' : 'transactions',
    open: open.filter((lot) => lot.quantity !== 0),
    closed,
    unexplained,
    incomplete: Array.from(unknown, (symbol) => ({ symbol })),
  };
}
