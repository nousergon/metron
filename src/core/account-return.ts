import { type Flow, yearlyRate } from './returns.ts';
import type { Transaction } from './transactions.ts';

type Cash = number | Record<string, number> | null;
type RatesByDay = Readonly<Record<string, Readonly<Record<string, number>>>>;

export type Observation<T extends Cash = number | null> = {
  day: string;
  holdings: number;
  cash: T;
  shares: Record<string, number>;
  cashFrom?: string;
};

type Day = {
  to: string;
  outsideMoney: number;
  /** The same money on the days it came or went, oldest first. */
  outsideFlows: Flow[];
  /** Which of that money or those shares has no known value in dollars, or null. Nothing else counts here. */
  outsideReason: string | null;
  price: number | null;
  return: number | null;
  income: number | null;
  costs: number | null;
  addsUp: boolean;
  /** Why the return is unknown. */
  reason: string | null;
};

function balances(cash: Cash) {
  return new Map(Object.entries(typeof cash === 'number' ? { USD: cash } : (cash ?? {})));
}

function add(cash: Map<string, number>, currency: string, amount: number) {
  cash.set(currency, (cash.get(currency) ?? 0) + amount);
}

export function rateOn(ratesByDay: RatesByDay, currency: string, day: string): number | null {
  if (currency === 'USD') return 1;
  const rates = ratesByDay[currency];
  if (!rates) return null;
  if (rates[day] !== undefined) return rates[day];
  let latest = '';
  for (const date of Object.keys(rates)) {
    if (date < day && date > latest) latest = date;
  }
  return rates[latest] ?? null;
}

function value(one: Observation<Cash>, rates: RatesByDay): number | null {
  if (one.cash === null) return null;
  let total = one.holdings;
  for (const [currency, amount] of balances(one.cash)) {
    if (amount === 0) continue;
    const rate = rateOn(rates, currency, one.day);
    if (rate === null) return null;
    total += amount * rate;
  }
  return total;
}

/** Adds the accounts observed on one evening. */
export function together(observations: readonly Observation[]): Observation;
export function together(observations: readonly Observation<Cash>[]): Observation<Cash>;
export function together(observations: readonly Observation<Cash>[]): Observation<Cash> {
  const first = observations[0];
  if (!first) throw new Error('Expected an account to combine');
  const shares = new Map<string, number>();
  let holdings = 0;
  const totals = new Map<string, number>();
  for (const one of observations) {
    if (one.day !== first.day) throw new Error('Accounts must be observed on the same day');
    holdings += one.holdings;
    for (const [currency, amount] of balances(one.cash)) add(totals, currency, amount);
    for (const [symbol, quantity] of Object.entries(one.shares)) {
      shares.set(symbol, (shares.get(symbol) ?? 0) + quantity);
    }
  }
  let cash: Cash = Object.fromEntries(totals);
  if (observations.some((one) => one.cash === null)) cash = null;
  else if (observations.every((one) => typeof one.cash === 'number')) cash = totals.get('USD') ?? 0;
  const result: Observation<Cash> = { day: first.day, holdings, cash, shares: Object.fromEntries(shares) };
  if (observations.some((one) => one.cashFrom !== first.cashFrom)) {
    // Sorted, so that the order of the accounts is no change of source.
    result.cashFrom = JSON.stringify(observations.map((one) => one.cashFrom).toSorted());
  } else if (first.cashFrom !== undefined) {
    result.cashFrom = first.cashFrom;
  }
  return result;
}

/** A sum, and how much went through it, whatever its sign. The rounding error of the sum is a tiny part of that. */
type Sum = { total: number; size: number };

const sums = (amounts: Map<string, number>) =>
  new Map<string, Sum>([...amounts].map(([name, amount]) => [name, { total: amount, size: Math.abs(amount) }]));

function put(amounts: Map<string, Sum>, name: string, amount: number) {
  const { total, size } = amounts.get(name) ?? { total: 0, size: 0 };
  amounts.set(name, { total: total + amount, size: size + Math.abs(amount) });
}

/**
 * By day, and a split before what was traded on its day. Within that by all that a row says, so that only equal rows
 * can change places and the last digit of a sum is the same in whatever order they come.
 */
function inOrder(a: Transaction, b: Transaction) {
  const split = (one: Transaction) => Number(one.kind === 'split');
  const text = (one: Transaction) => JSON.stringify(Object.entries(one).sort());
  const first = a.date.localeCompare(b.date) || split(b) - split(a);
  return first || Number(text(a) > text(b)) - Number(text(a) < text(b));
}

function matches(expected: Map<string, Sum>, actual: Map<string, number>, tolerance: number) {
  const keys = new Set([...expected.keys(), ...actual.keys()]);
  return Array.from(keys).every((key) => {
    const { total, size } = expected.get(key) ?? { total: 0, size: 0 };
    const own = actual.get(key) ?? 0;
    return Math.abs(own - total) <= tolerance + 1e-12 * (size + Math.abs(own));
  });
}

/** Why money or shares from outside have no value in dollars; null for a known value and for anything else. */
function unknownOutside(one: Transaction, rate: number | null): string | null {
  const transfer = one.kind === 'transfer-in' || one.kind === 'transfer-out';
  if (!transfer && one.kind !== 'deposit' && one.kind !== 'withdrawal') return null;
  if (transfer && (one.marketValue === undefined || one.marketValue === null)) {
    return `${one.date} shares transferred without market value`;
  }
  return rate === null ? `${one.date} missing exchange rate` : null;
}

function changes(
  from: Observation<Cash>,
  to: Observation<Cash>,
  transactions: Transaction[],
  flows: Flow[],
  rates: RatesByDay,
) {
  const cash = sums(balances(from.cash));
  let missingRate: string | null = null;
  const shares = sums(new Map(Object.entries(from.shares)));
  let missingValue = false;
  let outsideMoney = 0;
  let outsideReason: string | null = null;
  let income = 0;
  let costs = 0;
  // Each account records a split for itself, but the combined shares split only once.
  const splits = new Map<string, string>();
  for (const one of transactions.toSorted(inOrder)) {
    const currency = one.currency ?? 'USD';
    const rate = one.kind === 'split' ? 1 : rateOn(rates, currency, one.date);
    outsideReason ??= unknownOutside(one, rate);
    if (rate === null) {
      missingRate ??= one.date;
      continue;
    }
    let outside = 0;
    switch (one.kind) {
      case 'deposit':
      case 'withdrawal': {
        const amount = one.kind === 'deposit' ? one.amount : -one.amount;
        put(cash, currency, amount);
        outside = amount * rate;
        break;
      }
      case 'exchange':
        if (rateOn(rates, one.toCurrency, one.date) === null) missingRate ??= one.date;
        put(cash, currency, -one.amount);
        put(cash, one.toCurrency, one.toAmount);
        break;
      case 'dividend':
      case 'interest':
        put(cash, currency, one.amount);
        income += one.amount * rate;
        break;
      case 'fee':
        put(cash, currency, -one.amount);
        costs += one.amount * rate;
        break;
      case 'split': {
        const split = JSON.stringify([one.date, one.symbol, one.ratio]);
        const account = splits.get(split) ?? one.account;
        splits.set(split, account);
        if (account === one.account) {
          const { total, size } = shares.get(one.symbol) ?? { total: 0, size: 0 };
          shares.set(one.symbol, { total: total * one.ratio, size: size * one.ratio });
        }
        break;
      }
      case 'transfer-in':
      case 'transfer-out': {
        const sign = one.kind === 'transfer-in' ? 1 : -1;
        put(shares, one.symbol, sign * one.quantity);
        if (one.marketValue === undefined || one.marketValue === null) missingValue = true;
        else outside = sign * one.marketValue * rate;
        break;
      }
      case 'buy':
      case 'reinvest':
      case 'sell': {
        const sign = one.kind === 'sell' ? -1 : 1;
        put(shares, one.symbol, sign * one.quantity);
        const fees = one.fees ?? 0;
        // An amount given in place of a purchase price already includes the fees.
        const amount = one.price ? sign * one.quantity * one.price + fees : (one.amount ?? 0);
        put(cash, currency, -amount);
        costs += fees * rate;
        break;
      }
    }
    if (outside !== 0) {
      outsideMoney += outside;
      flows.push({ day: one.date, amount: outside });
    }
  }

  const sharesMatch = matches(shares, new Map(Object.entries(to.shares)), 1e-6);
  const cashMatches = matches(cash, balances(to.cash), 0.01);
  return { outsideMoney, outsideReason, income, costs, sharesMatch, cashMatches, missingValue, missingRate };
}

function unavailable(days: Day[], reason: string) {
  return { days, reason, afterCosts: null, beforeCosts: null, moneyWeightedPerYear: null, gain: null, costs: null };
}

/** Whole-account returns, with outside money invested from the start of each interval. */
export function accountReturn(input: {
  observations: readonly Observation<Cash>[];
  transactions: readonly Transaction[];
  ratesByDay?: RatesByDay;
}) {
  const observations = input.observations.toSorted((a, b) => a.day.localeCompare(b.day));
  const transactions = input.transactions.toSorted((a, b) => a.date.localeCompare(b.date));
  const rates = input.ratesByDay ?? {};
  let from = observations[0];
  if (!from || observations.length < 2) return unavailable([], 'Need at least two observations');

  const days: Day[] = [];
  const flows: Flow[] = [];
  let opening = value(from, rates);
  if (opening !== null) flows.push({ day: from.day, amount: -opening });
  let reason: string | null = null;
  let after = 1;
  let before = 1;
  let gain = 0;
  let costs = 0;
  let index = 0;

  // Consume each transaction once, excluding those already reflected in the first close.
  function through(day: string) {
    const start = index;
    let next = transactions[index];
    while (next && next.date <= day) next = transactions[++index];
    return transactions.slice(start, index);
  }
  through(from.day);
  for (const to of observations.slice(1)) {
    if (from.day === to.day) throw new Error('Duplicate observation day');
    const moved: Flow[] = [];
    const change = changes(from, to, through(to.day), moved, rates);
    // For the investor's own rate, money paid in is money that left.
    flows.push(...moved.map(({ day, amount }) => ({ day, amount: -amount })));
    const closing = value(to, rates);
    const { outsideMoney, income, sharesMatch } = change;
    const day: Day = {
      to: to.day,
      outsideMoney,
      outsideFlows: moved,
      outsideReason: change.outsideReason,
      price: null,
      return: null,
      income,
      costs: change.costs,
      addsUp: false,
      reason: null,
    };
    days.push(day);
    if (from.cash === null || to.cash === null || from.cashFrom !== to.cashFrom) {
      day.income = null;
      day.costs = null;
      day.reason = from.cashFrom !== to.cashFrom ? `${to.day} cash source changed` : `${to.day} cash unknown`;
    } else if (opening === null || closing === null || change.missingRate !== null) {
      day.income = null;
      day.costs = null;
      const missing = opening === null ? from.day : (change.missingRate ?? to.day);
      day.reason = `${to.day} missing exchange rate${missing === to.day ? '' : ` for ${missing}`}`;
    } else {
      const base = opening + outsideMoney;
      if (change.missingValue) day.reason = `${to.day} shares transferred without market value`;
      else if (!sharesMatch) day.reason = `${to.day} shares do not add up`;
      else if (!change.cashMatches) day.reason = `${to.day} value does not add up`;
      else {
        day.addsUp = true;
        day.price = closing - base - income + change.costs;
      }
      if (day.addsUp && base <= 0) day.reason = `${to.day} starting value with outside money is zero or less`;
      else if (day.addsUp) {
        day.return = closing / base - 1;
        after *= closing / base;
        before *= (closing + change.costs) / base;
        gain += closing - base;
        costs += change.costs;
      }
    }
    reason ??= day.reason;
    opening = closing;
    from = to;
  }
  if (reason !== null) return unavailable(days, reason);
  if (opening !== null) flows.push({ day: from.day, amount: opening });
  return {
    days,
    reason,
    afterCosts: after - 1,
    beforeCosts: before - 1,
    moneyWeightedPerYear: yearlyRate(flows).perYear,
    gain,
    costs,
  };
}
