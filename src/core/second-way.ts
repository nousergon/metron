/**
 * What an account held on each day, worked out backwards from its newest statement. It takes nothing from the recorded
 * evenings and no calculation of the pages, so that a mistake which those share shows.
 */
import type { Transaction } from './transactions.ts';

type Statement = {
  day: string;
  holdings: { complete: boolean; rows: readonly { symbol: string; quantity: number }[] };
  cash: readonly { currency: string; amount: number }[] | null;
  transactions: readonly Transaction[];
};
type Amounts = Map<string, number>;
type Held = { shares: Amounts; cash: Amounts };
/** What is left after taking back, and how much of it can be there although nothing is. */
type Left = Map<string, { sum: number; rest: number }>;

/** The rounding error of a sum is less than this part of what went through it. */
const ERROR = 1e-12;
/** A broker rounds what a split gives, so what is left of divided shares can be this much. */
const DIVIDED = 1e-6;

function add(left: Left, name: string, amount: number) {
  const { sum, rest } = left.get(name) ?? { sum: 0, rest: 0 };
  left.set(name, { sum: sum + amount, rest: rest + ERROR * Math.abs(amount) });
}

/** The amounts, where no more than a rest is nothing. */
const known = (left: Left) =>
  new Map(Array.from(left, ([name, { sum, rest }]) => [name, Math.abs(sum) <= rest ? 0 : sum] as const));

/** Takes back what a transaction did. An amount that nobody knows makes the cash no number from there on. */
function undo(one: Transaction, shares: Left, cash: Left) {
  switch (one.kind) {
    case 'buy':
    case 'reinvest':
      add(shares, one.symbol, -one.quantity);
      // An amount in place of a price has the fees in it.
      add(cash, one.currency, one.price ? one.quantity * one.price + (one.fees ?? 0) : (one.amount ?? Number.NaN));
      break;
    case 'sell':
      add(shares, one.symbol, one.quantity);
      add(cash, one.currency, (one.fees ?? 0) - one.quantity * one.price);
      break;
    case 'deposit':
    case 'dividend':
    case 'interest':
      add(cash, one.currency, -one.amount);
      break;
    case 'withdrawal':
    case 'fee':
      add(cash, one.currency, one.amount);
      break;
    case 'exchange':
      add(cash, one.currency, one.amount);
      add(cash, one.toCurrency, -one.toAmount);
      break;
    case 'split': {
      const { sum, rest } = shares.get(one.symbol) ?? { sum: 0, rest: 0 };
      shares.set(one.symbol, { sum: sum / one.ratio, rest: rest / one.ratio + DIVIDED });
      break;
    }
    case 'transfer-in':
      add(shares, one.symbol, -one.quantity);
      break;
    case 'transfer-out':
      add(shares, one.symbol, one.quantity);
      break;
  }
}

/** The shares and the cash at the end of each of `days`, or null for a day of which nobody knows them. */
export function heldOn({ day: last, holdings, cash, transactions }: Statement, days: readonly string[]) {
  // A split comes before the trades of its day, so it is taken back after them.
  const first = ({ kind }: Transaction) => Number(kind !== 'split');
  const past = transactions
    .filter(({ date }) => date <= last)
    .sort((a, b) => b.date.localeCompare(a.date) || first(b) - first(a));
  // What came before the first transaction isn't in the list, also if nothing is left when all are taken back.
  const since = past.at(-1)?.date ?? last;
  const shares: Left = new Map();
  const money: Left = new Map();
  for (const { symbol, quantity } of holdings.rows) add(shares, symbol, quantity);
  for (const { currency, amount } of cash ?? []) add(money, currency, amount);

  const result = new Map<string, Held | null>(days.map((day) => [day, null]));
  if (!holdings.complete || cash === null) return result;
  let next = 0;
  for (const day of days.filter((one) => one >= since && one <= last).sort((a, b) => b.localeCompare(a))) {
    for (let one = past[next]; one && one.date > day; one = past[++next]) undo(one, shares, money);
    const held = { shares: known(shares), cash: known(money) };
    if (![...held.cash.values(), ...held.shares.values()].every(Number.isFinite)) break;
    for (const [symbol, quantity] of held.shares) if (quantity === 0) held.shares.delete(symbol);
    result.set(day, held);
  }
  return result;
}
