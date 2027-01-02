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

function cashValue(one: { day: string; cash: Cash }, rates: RatesByDay): number | null {
  if (one.cash === null) return null;
  let total = 0;
  for (const [currency, amount] of balances(one.cash)) {
    if (amount === 0) continue;
    const rate = rateOn(rates, currency, one.day);
    if (rate === null) return null;
    total += amount * rate;
  }
  return total;
}

function value(one: Observation<Cash>, rates: RatesByDay): number | null {
  const cash = cashValue(one, rates);
  return cash === null ? null : one.holdings + cash;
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

function close(actual: number, expected: number, tolerance: number): boolean {
  return Math.abs(actual - expected) <= tolerance + 1e-12 * Math.max(Math.abs(actual), Math.abs(expected));
}

function matches(expected: Map<string, number>, actual: Map<string, number>, tolerance: number) {
  const keys = new Set([...expected.keys(), ...actual.keys()]);
  return Array.from(keys).every((key) => close(actual.get(key) ?? 0, expected.get(key) ?? 0, tolerance));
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

type Known = { day: string; cash: Cash; cashFrom?: string; shares: Readonly<Record<string, number>> | null };

function changes(from: Known, to: Known, transactions: readonly Transaction[], flows: Flow[], rates: RatesByDay) {
  const cash = balances(from.cash);
  let missingRate: string | null = null;
  const shares = new Map(Object.entries(from.shares ?? {}));
  let missingValue = false;
  let outsideMoney = 0;
  let outsideReason: string | null = null;
  let income = 0;
  let costs = 0;
  // Each account records a split for itself, but the combined shares split only once.
  const splits = new Map<string, string>();
  for (const one of transactions) {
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
        add(cash, currency, amount);
        outside = amount * rate;
        break;
      }
      case 'exchange':
        if (rateOn(rates, one.toCurrency, one.date) === null) missingRate ??= one.date;
        add(cash, currency, -one.amount);
        add(cash, one.toCurrency, one.toAmount);
        break;
      case 'dividend':
      case 'interest':
        add(cash, currency, one.amount);
        income += one.amount * rate;
        break;
      case 'fee':
        add(cash, currency, -one.amount);
        costs += one.amount * rate;
        break;
      case 'split': {
        const split = JSON.stringify([one.date, one.symbol, one.ratio]);
        const account = splits.get(split) ?? one.account;
        splits.set(split, account);
        if (account === one.account) shares.set(one.symbol, (shares.get(one.symbol) ?? 0) * one.ratio);
        break;
      }
      case 'transfer-in':
      case 'transfer-out': {
        const sign = one.kind === 'transfer-in' ? 1 : -1;
        shares.set(one.symbol, (shares.get(one.symbol) ?? 0) + sign * one.quantity);
        if (one.marketValue === undefined || one.marketValue === null) missingValue = true;
        else outside = sign * one.marketValue * rate;
        break;
      }
      case 'buy':
      case 'reinvest':
      case 'sell': {
        const sign = one.kind === 'sell' ? -1 : 1;
        shares.set(one.symbol, (shares.get(one.symbol) ?? 0) + sign * one.quantity);
        const fees = one.fees ?? 0;
        // An amount given in place of a purchase price already includes the fees.
        const amount = one.price ? sign * one.quantity * one.price + fees : (one.amount ?? 0);
        add(cash, currency, -amount);
        costs += fees * rate;
        break;
      }
    }
    if (outside !== 0) {
      outsideMoney += outside;
      flows.push({ day: one.date, amount: outside });
    }
  }

  const sharesMatch = matches(shares, new Map(Object.entries(to.shares ?? {})), 1e-6);
  const cashMatches = matches(cash, balances(to.cash), 0.01);
  return { outsideMoney, outsideReason, income, costs, sharesMatch, cashMatches, missingValue, missingRate };
}

/** Why the one evening and the transactions since don't give the other, or null if they do. */
function fault(from: Known, to: Known, change: ReturnType<typeof changes>, rates: RatesByDay) {
  const because = (reason: string, unknown = false) => ({ reason: `${to.day} ${reason}`, unknown });
  if (from.cashFrom !== to.cashFrom) return because('cash source changed', true);
  if (from.cash === null || to.cash === null) return because('cash unknown', true);
  const unrated = cashValue(from, rates) === null ? from.day : change.missingRate;
  if (unrated !== null || cashValue(to, rates) === null) {
    return because(`missing exchange rate${(unrated ?? to.day) === to.day ? '' : ` for ${unrated}`}`, true);
  }
  if (change.missingValue) return because('shares transferred without market value');
  if (!from.shares || !to.shares || !change.sharesMatch) return because('shares do not add up');
  return change.cashMatches ? null : because('value does not add up');
}

/** Whether the return takes the one evening and the transactions since for what gives the other. */
export function addsUp(from: Known, to: Known, transactions: readonly Transaction[], rates: RatesByDay): boolean {
  return fault(from, to, changes(from, to, transactions, [], rates), rates) === null;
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
    const { outsideMoney, income } = change;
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
    const wrong = fault(from, to, change, rates);
    if (wrong?.unknown) {
      day.income = null;
      day.costs = null;
    }
    if (wrong || opening === null || closing === null) day.reason = wrong?.reason ?? null;
    else {
      const base = opening + outsideMoney;
      day.addsUp = true;
      day.price = closing - base - income + change.costs;
      if (base <= 0) day.reason = `${to.day} starting value with outside money is zero or less`;
      else {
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
