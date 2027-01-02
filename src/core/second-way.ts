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

/** No broker lists finer parts of a share. Rounding to them takes away what sums of binary fractions leave. */
const exact = (amount: number) => Math.round(amount * 1e9) / 1e9;
/** A broker rounds what a split gives, so what is left of a divided share is less than this. */
const REST = 1e-6;

function add(amounts: Amounts, name: string, amount: number) {
  amounts.set(name, exact((amounts.get(name) ?? 0) + amount));
}

/** Takes back what a transaction did, and notes whose shares a split divided. An amount that nobody knows makes the cash no number from there on. */
function undo(one: Transaction, { shares, cash }: Held, divided: Set<string>) {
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
    case 'split':
      shares.set(one.symbol, (shares.get(one.symbol) ?? 0) / one.ratio);
      divided.add(one.symbol);
      break;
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
  const held: Held = { shares: new Map(), cash: new Map() };
  const divided = new Set<string>();
  for (const { symbol, quantity } of holdings.rows) add(held.shares, symbol, quantity);
  for (const { currency, amount } of cash ?? []) add(held.cash, currency, amount);

  const result = new Map<string, Held | null>(days.map((day) => [day, null]));
  if (!holdings.complete || cash === null) return result;
  let next = 0;
  for (const day of days.filter((one) => one >= since && one <= last).sort((a, b) => b.localeCompare(a))) {
    for (let one = past[next]; one && one.date > day; one = past[++next]) undo(one, held, divided);
    if (![...held.cash.values(), ...held.shares.values()].every(Number.isFinite)) break;
    result.set(day, {
      shares: new Map(
        [...held.shares].filter(([symbol, quantity]) => Math.abs(quantity) >= (divided.has(symbol) ? REST : 1e-9)),
      ),
      cash: new Map(held.cash),
    });
  }
  return result;
}
