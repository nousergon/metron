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

function byDay(rows: readonly { day: string | null; quantity: number }[]) {
  const shares = new Map<string | null, number>();
  for (const { day, quantity } of rows) shares.set(day, (shares.get(day) ?? 0) + quantity);
  return shares;
}

/**
 * The lots of a symbol are known if one list explains all of it: the broker's, or the transactions where the broker
 * lists nothing of it. Two lists may take different lots for the same shares. So where one alone isn't enough, every
 * sale is shown from the list that has it, and the symbol is called incomplete.
 */
export function fromStatement(statement: Input): AccountLots {
  const { holdings, openLots, transactions } = statement;
  const account = statement.account.id;
  const broker = brokerLots(statement);
  const own = lots(transactions.map((one) => ({ ...one, account })));
  const open = openLots.complete ? broker.open : own.open;
  const sales = transactions.flatMap((one) => (one.kind === 'sell' ? [{ ...one, day: one.date }] : []));

  const closed: Closed[] = [];
  const incomplete: { symbol: string }[] = [];
  for (const symbol of new Set([...open, ...broker.closed, ...sales].map((one) => one.symbol))) {
    const is = (one: { symbol: string }) => one.symbol === symbol;
    const listed = broker.closed.filter(is);
    const shares = byDay(listed.map((one) => ({ ...one, day: one.closed })));
    // The days on which more was sold than the broker lists.
    const missed = new Set<string | null>();
    for (const [day, sold] of byDay(sales.filter(is))) {
      const some = shares.get(day) ?? 0;
      if (some < sold && !sameShares(some, sold)) missed.add(day);
    }
    const added = own.closed.filter((one) => is(one) && missed.has(one.closed));
    const replaced = new Set<string | null>(added.map((one) => one.closed));
    closed.push(...listed.filter((one) => !replaced.has(one.closed)), ...added);
    const known = openLots.complete ? !missed.size : !listed.length && !own.incomplete.some(is);
    if (!known) incomplete.push({ symbol });
  }
  closed.sort((a, b) => (a.closed ?? '').localeCompare(b.closed ?? ''));
  const unexplained = reconcile(holdings, open, closed);
  return {
    from: openLots.complete ? 'broker' : 'transactions',
    open: open.filter((lot) => lot.quantity !== 0),
    closed,
    unexplained,
    incomplete,
  };
}
