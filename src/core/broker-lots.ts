import type { Statement } from '../data/statement.ts';
import { type ClosedLot, lots, NOTHING, type OpenLot, term } from './lots.ts';
import type { Transaction } from './transactions.ts';

export type Closed = Omit<ClosedLot, 'closed' | 'proceeds'> & { closed: string | null; proceeds: number | null };
type Shares = { symbol: string; quantity: number };
export type AccountLots = {
  from: 'broker' | 'transactions';
  open: OpenLot[];
  closed: Closed[];
  unexplained: Shares[];
  /** The symbols with lots that nobody can know: what is unexplained, and where a sale has no lot. */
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

/** In exact sums: more than any float has. */
const DECIMALS = 400;

type Sale = Extract<Transaction, { kind: 'sell' }>;

/** What the numbers are more than others, added as the decimal numbers that they are written as: nothing is rounded. */
function beyond(numbers: readonly number[], others: readonly number[]) {
  const exact = (number: number) => {
    const [digits = '', exponent] = number.toExponential().split('e');
    const [whole = '', part = ''] = digits.split('.');
    return BigInt(whole + part) * 10n ** BigInt(DECIMALS + Number(exponent) - part.length);
  };
  const added = (all: bigint, one: number) => all + exact(one);
  return Number(`${numbers.reduce(added, 0n) - others.reduce(added, 0n)}e-${DECIMALS}`);
}

/** What was sold on each day beyond the lots that are listed for it. Nobody knows which lots those shares were. */
function withoutLots(sales: readonly Sale[], listed: readonly Closed[]): Closed[] {
  const rows: Closed[] = [];
  for (const group of Map.groupBy(sales, (one) => JSON.stringify([one.date, one.currency])).values()) {
    const [first] = group;
    if (!first) continue;
    const { account, symbol, currency, date: closed } = first;
    const lots = listed.filter((one) => one.closed === closed && one.currency === currency);
    const quantity = beyond(
      group.map((one) => one.quantity),
      lots.map((one) => one.quantity),
    );
    if (quantity < NOTHING) continue;
    const received = lots.map((one) => one.proceeds).filter((one) => one !== null);
    const proceeds =
      received.length < lots.length
        ? null
        : beyond(
            group.map((one) => one.quantity * one.price),
            [...group.map((one) => one.fees ?? 0), ...received],
          );
    rows.push({
      ...{ account, symbol, currency, acquired: null, closed, quantity, proceeds },
      ...{ cost: null, gain: null, term: 'unknown' },
    });
  }
  return rows;
}

/**
 * The sold lots of a symbol come from one list: the broker's, or the transactions where the broker lists nothing of it.
 * Two lists can take different lots for the same shares, so a sale that the list doesn't have is there without its cost
 * and the symbol is incomplete. It is incomplete too where the open lots can't be from the same list
 * or aren't the shares that are held.
 */
export function fromStatement(statement: Input): AccountLots {
  const { holdings, openLots } = statement;
  const account = statement.account.id;
  const transactions = statement.transactions.map((one) => ({ ...one, account }));
  const broker = brokerLots(statement);
  const own = lots(transactions);
  const open = openLots.complete ? broker.open : own.open;
  const sales = transactions.filter((one) => one.kind === 'sell').filter((one) => one.quantity >= NOTHING);

  const closed: Closed[] = [];
  const incomplete = new Set<string>();
  const rows = [...broker.open, ...broker.closed, ...sales, ...own.open, ...own.incomplete];
  for (const symbol of new Set(rows.map((one) => one.symbol))) {
    const is = (one: { symbol: string }) => one.symbol === symbol;
    const listed = broker.closed.filter(is);
    const named = listed.length > 0 || broker.open.some(is);
    const byBroker = named || openLots.complete;
    const sold = byBroker ? listed : own.closed.filter(is);
    const unknown = withoutLots(sales.filter(is), sold);
    closed.push(...sold, ...unknown);
    // Where the broker names the symbol, all of its open lots must be there: a part of them or the sold ones don't tell
    // which are left. Where it doesn't, the transactions must explain that alone.
    const known = named ? openLots.complete : !own.incomplete.some(is) && !(byBroker && own.open.some(is));
    if (!known || unknown.length) incomplete.add(symbol);
  }
  closed.sort((a, b) => (a.closed ?? '').localeCompare(b.closed ?? ''));
  const unexplained = reconcile(holdings, open, closed);
  for (const { symbol } of unexplained) incomplete.add(symbol);
  return {
    from: openLots.complete ? 'broker' : 'transactions',
    open: open.filter((lot) => lot.quantity !== 0),
    closed,
    unexplained,
    incomplete: Array.from(incomplete, (symbol) => ({ symbol })),
  };
}
