import type { Statement } from '../data/statement.ts';
import { type ClosedLot, lots, type OpenLot, term } from './lots.ts';
import type { Transaction } from './transactions.ts';

type Open = OpenLot & { currency: string };
export type Closed = Omit<ClosedLot, 'closed' | 'proceeds'> & { closed: string | null; proceeds: number | null };
type Shares = { symbol: string; quantity: number };
type Result = {
  from: 'broker' | 'transactions';
  open: Open[];
  closed: Closed[];
  trades: LotTrade[];
  unexplained: Shares[];
};

export const reportedTradeKinds: readonly Transaction['kind'][] = ['buy', 'reinvest', 'sell', 'transfer-in'];

export function reportedTradeSymbol(one: Transaction): string | undefined {
  return 'symbol' in one && reportedTradeKinds.includes(one.kind) ? one.symbol : undefined;
}

const order = { buy: 0, 'transfer-in': 1, sell: 2 };
type Daily = Shares & { date: string; currency: string; kind: keyof typeof order; amount: number };

type LotTrade = Extract<Transaction, { kind: Daily['kind'] }>;

function tradesOf({ account, transactions }: Statement, open: Open[], closed: Closed[]): LotTrade[] {
  const reported = new Set<string>();
  for (const one of transactions) {
    const symbol = reportedTradeSymbol(one);
    if (symbol !== undefined) reported.add(symbol);
  }

  const daily = new Map<string, Daily>();
  function add(one: Daily): void {
    const key = JSON.stringify([one.date, one.kind, one.symbol, one.currency]);
    const previous = daily.get(key);
    if (previous) {
      previous.quantity += one.quantity;
      previous.amount += one.amount;
    } else daily.set(key, one);
  }

  for (const lot of [...open, ...closed]) {
    const { symbol, acquired, quantity, currency, cost } = lot;
    if (reported.has(symbol) || acquired === null || quantity <= 0) continue;
    const shares = { symbol, quantity, currency };
    add({ ...shares, date: acquired, kind: cost === null ? 'transfer-in' : 'buy', amount: cost ?? 0 });
    if ('closed' in lot && lot.closed !== null && lot.proceeds !== null) {
      add({ ...shares, date: lot.closed, kind: 'sell', amount: lot.proceeds });
    }
  }

  const trades: LotTrade[] = [];
  const sorted = [...daily.values()].sort(
    (a, b) => a.date.localeCompare(b.date) || order[a.kind] - order[b.kind] || a.symbol.localeCompare(b.symbol),
  );
  for (const { kind, amount, ...shares } of sorted) {
    const base = { account: account.id, ...shares };
    if (kind === 'transfer-in') trades.push({ ...base, kind, costPerShare: null });
    else if (amount > 0) {
      if (kind === 'buy') trades.push({ ...base, kind, amount });
      else trades.push({ ...base, kind, amount, price: amount / shares.quantity });
    }
  }
  return trades;
}

function brokerLots({ account: { id: account }, openLots, closedLots }: Statement) {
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

function transactionLots({ transactions, holdings }: Statement) {
  const result = lots(transactions);
  const currencies = new Map<string, string>();
  for (const one of transactions) {
    if (one.kind === 'buy' || one.kind === 'reinvest' || one.kind === 'transfer-in') {
      currencies.set(one.symbol, one.currency);
    }
  }
  for (const row of holdings.rows) currencies.set(row.symbol, row.currency);
  const open = result.open.map((lot) => ({ ...lot, currency: currencies.get(lot.symbol) ?? 'USD' }));
  return { open, closed: result.closed };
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
    if (Math.max(total, shares) <= Math.min(total, shares) + 0.000001) continue;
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
  const { open, closed } = broker ? brokerLots(statement) : transactionLots(statement);
  const trades = broker ? tradesOf(statement, open, closed) : [];
  const unexplained = reconcile(statement.holdings, open, closed);
  return {
    from: broker ? 'broker' : 'transactions',
    open: open.filter((lot) => lot.quantity !== 0),
    closed,
    trades,
    unexplained,
  };
}
