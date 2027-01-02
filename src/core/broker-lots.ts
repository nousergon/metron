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

/** Of a share, in exact sums: more than any quantity from `NOTHING` on has. */
const DECIMALS = 24;

type Sale = Extract<Transaction, { kind: 'sell' }>;

/** Adds quantities as the decimal numbers that they are, so that nothing of them is lost or left over. */
function total(quantities: readonly number[], minus: readonly number[] = []) {
  const exact = (quantity: number) => {
    // A float keeps the first 15 digits of a decimal number.
    const [digits = '', exponent] = quantity.toExponential(14).split('e');
    return BigInt(digits.replace('.', '')) * 10n ** BigInt(Number(exponent) + DECIMALS - 14);
  };
  const added = (all: bigint, one: number) => all + exact(one);
  return Number(quantities.reduce(added, 0n) - minus.reduce(added, 0n)) / 10 ** DECIMALS;
}

function sum(values: readonly (number | null)[]) {
  return values.reduce<number | null>((all, one) => (all === null || one === null ? null : all + one), 0);
}

/** What was sold on each day beyond the lots that are listed for it. Nobody knows which lots those shares were. */
function withoutLots(sales: readonly Sale[], listed: readonly Closed[]): Closed[] {
  const rows: Closed[] = [];
  for (const group of Map.groupBy(sales, (one) => JSON.stringify([one.date, one.currency])).values()) {
    const [first] = group;
    if (!first) continue;
    const { account, symbol, currency, date: closed } = first;
    const lots = listed.filter((one) => one.closed === closed && one.currency === currency && one.quantity >= NOTHING);
    const quantity = total(
      group.map((one) => one.quantity),
      lots.map((one) => one.quantity),
    );
    if (quantity < NOTHING) continue;
    const proceeds = sum([
      ...group.map((one) => one.quantity * one.price - (one.fees ?? 0)),
      ...lots.map((one) => one.proceeds && -one.proceeds),
    ]);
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
  const rows = [...open, ...broker.closed, ...sales, ...own.open, ...own.incomplete];
  for (const symbol of new Set(rows.map((one) => one.symbol))) {
    const is = (one: { symbol: string }) => one.symbol === symbol;
    const listed = broker.closed.filter(is);
    const explained = !own.incomplete.some(is);
    if (explained && !openLots.complete && !listed.length) {
      closed.push(...own.closed.filter(is));
      continue;
    }
    const unknown = withoutLots(sales.filter(is), listed);
    closed.push(...listed, ...unknown);
    // Where the broker names the symbol, its list of the open lots must be there too: the sold ones don't tell which
    // are left. Where it doesn't, the transactions must have nothing of it either.
    const named = listed.length > 0 || (openLots.complete && open.some(is));
    const known = named ? openLots.complete : explained && !own.open.some(is);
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
