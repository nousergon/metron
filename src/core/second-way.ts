/**
 * The value and the return of all accounts together, from what the brokers report now and the transactions before it.
 * It takes nothing from the recorded evenings and no calculation of the pages, so that a mistake there shows.
 */
import type { Transaction } from './transactions.ts';

type Amounts = Map<string, number>;
type ByDay = Readonly<Record<string, number>>;
export type Reported = {
  day: string;
  holdings: readonly { symbol: string; quantity: number; currency: string; value: number | null }[];
  cash: readonly { currency: string; amount: number }[] | null;
  transactions: readonly Transaction[];
};
type Input = {
  accounts: readonly Reported[];
  /** The closes of each symbol that has a price file, and the rates of each currency. */
  closes: ReadonlyMap<string, ReadonlyMap<string, number>>;
  rates: Readonly<Record<string, ByDay>>;
  /** The days to value, oldest first. None is later than what an account reports. */
  days: readonly string[];
};
export type Point = {
  day: string;
  value: number | null;
  /** The part of it that only the broker's newest price gives. */
  loose: number;
  /** The money that came from outside since the day before in the list. */
  outside: number | null;
};

const NOTHING = 1e-6;

function add(amounts: Amounts, name: string, amount: number) {
  amounts.set(name, (amounts.get(name) ?? 0) + amount);
}

function rateOn(rates: Input['rates'], currency: string, day: string) {
  if (currency === 'USD') return 1;
  const own = Object.hasOwn(rates, currency) ? rates[currency] : undefined;
  const last = Object.keys(own ?? {}).reduce((best, one) => (one <= day && one > best ? one : best), '');
  return own?.[last] ?? null;
}

/** Takes back what a transaction did to shares and cash. Returns the money from outside, null if nobody knows it. */
function undo(one: Transaction, shares: Amounts, cash: Amounts): number | null {
  switch (one.kind) {
    case 'buy':
    case 'reinvest':
      add(shares, one.symbol, -one.quantity);
      add(cash, one.currency, one.price ? one.quantity * one.price + (one.fees ?? 0) : (one.amount ?? Number.NaN));
      return 0;
    case 'sell':
      add(shares, one.symbol, one.quantity);
      add(cash, one.currency, (one.fees ?? 0) - one.quantity * one.price);
      return 0;
    case 'dividend':
    case 'interest':
      add(cash, one.currency, -one.amount);
      return 0;
    case 'fee':
      add(cash, one.currency, one.amount);
      return 0;
    case 'deposit':
      add(cash, one.currency, -one.amount);
      return one.amount;
    case 'withdrawal':
      add(cash, one.currency, one.amount);
      return -one.amount;
    case 'exchange':
      add(cash, one.currency, one.amount);
      add(cash, one.toCurrency, -one.toAmount);
      return 0;
    case 'split':
      shares.set(one.symbol, (shares.get(one.symbol) ?? 0) / one.ratio);
      return 0;
    case 'transfer-in':
      add(shares, one.symbol, -one.quantity);
      return one.marketValue ?? null;
    case 'transfer-out':
      add(shares, one.symbol, one.quantity);
      return one.marketValue === undefined ? null : -one.marketValue;
  }
}

/** One pass from the newest day back to the oldest. */
export function backwards({ accounts, closes, rates, days }: Input): Point[] {
  const books = accounts.map(({ day, holdings, cash, transactions }) => {
    const past = transactions.filter(({ date }) => date <= day);
    const newest = new Map<string, number>();
    const shares: Amounts = new Map();
    const currencies = new Map<string, string>();
    for (const one of transactions) if ('symbol' in one && one.symbol) currencies.set(one.symbol, one.currency);
    for (const { symbol, quantity, currency, value } of holdings) {
      add(shares, symbol, quantity);
      currencies.set(symbol, currency);
      if (value !== null) newest.set(symbol, value / quantity);
    }
    const money: Amounts = new Map();
    for (const { currency, amount } of cash ?? [{ currency: 'USD', amount: Number.NaN }]) add(money, currency, amount);
    // Nobody knows what came before the first transaction that the broker still lists.
    return { shares, money, newest, currencies, past: past.toReversed(), first: past[0]?.date ?? day, next: 0 };
  });

  /** What all accounts are worth on a day, once everything after it is taken back. */
  function worth(day: string) {
    let value = 0;
    let loose = 0;
    for (const { shares, money, newest, currencies, first } of books) {
      const some = [...shares.values(), ...money.values()].some((one) => !(Math.abs(one) < NOTHING));
      if (some && day < first) return { value: null, loose: 0 };
      for (const [currency, amount] of money) {
        const rate = Math.abs(amount) < NOTHING ? 0 : rateOn(rates, currency, day);
        if (rate === null) return { value: null, loose: 0 };
        value += amount * rate;
      }
      for (const [symbol, quantity] of shares) {
        if (Math.abs(quantity) < NOTHING) continue;
        const file = closes.get(symbol);
        const price = file ? file.get(day) : newest.get(symbol);
        const rate = rateOn(rates, currencies.get(symbol) ?? '', day);
        if (price === undefined || rate === null) return { value: null, loose: 0 };
        value += quantity * price * rate;
        if (!file) loose += Math.abs(quantity * price * rate);
      }
    }
    return Number.isFinite(value) ? { value, loose } : { value: null, loose: 0 };
  }

  /** Takes back all after a day. Returns what came from outside in dollars. */
  function back(day: string): number | null {
    let outside: number | null = 0;
    for (const book of books) {
      for (let one = book.past[book.next]; one && one.date > day; one = book.past[++book.next]) {
        const amount = undo(one, book.shares, book.money);
        const rate = amount === 0 ? 0 : rateOn(rates, one.currency, one.date);
        outside = outside === null || amount === null || rate === null ? null : outside + amount * rate;
      }
    }
    return outside;
  }

  const points: Point[] = [];
  for (const day of days.toReversed()) {
    const outside = back(day);
    const after = points.at(-1);
    if (after) after.outside = outside;
    points.push({ day, ...worth(day), outside: 0 });
  }
  return points.reverse();
}

/** The return from one day to another with the money from outside there from the start of its day. */
export function returned(points: readonly Point[], from: string, to: string) {
  const some = points.filter(({ day }) => day >= from && day <= to);
  if (some[0]?.day !== from || some.at(-1)?.day !== to) return null;
  let growth = 1;
  let loose = 0;
  for (const [i, { value, outside, ...one }] of some.entries()) {
    const before = some[i - 1];
    if (value === null || (before && (outside === null || before.value === null))) return null;
    if (before) {
      const base = (before.value ?? 0) + (outside ?? 0);
      if (base <= 0) return null;
      growth *= value / base;
    }
    if (value > 0) loose = Math.max(loose, one.loose / value);
  }
  return { change: growth - 1, loose };
}
