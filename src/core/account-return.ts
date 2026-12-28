import { type Flow, yearlyRate } from './returns.ts';
import type { Transaction } from './transactions.ts';

export type Observation = {
  day: string;
  holdings: number;
  cash: number | null;
  shares: Record<string, number>;
  cashFrom?: string;
};

type Day = {
  to: string;
  outsideMoney: number;
  price: number | null;
  return: number | null;
  income: number | null;
  costs: number | null;
  addsUp: boolean;
};

/** Adds the accounts observed on one evening. */
export function together(observations: readonly Observation[]): Observation {
  const first = observations[0];
  if (!first) throw new Error('Expected an account to combine');
  const shares = new Map<string, number>();
  let holdings = 0;
  let cash: number | null = 0;
  for (const one of observations) {
    if (one.day !== first.day) throw new Error('Accounts must be observed on the same day');
    holdings += one.holdings;
    cash = cash === null || one.cash === null ? null : cash + one.cash;
    for (const [symbol, quantity] of Object.entries(one.shares)) {
      shares.set(symbol, (shares.get(symbol) ?? 0) + quantity);
    }
  }
  const result: Observation = { day: first.day, holdings, cash, shares: Object.fromEntries(shares) };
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

function changes(from: Observation, to: Observation, transactions: Transaction[], flows: Flow[]) {
  const shares = new Map(Object.entries(from.shares));
  let missingValue = false;
  let outsideMoney = 0;
  let price = to.holdings - from.holdings;
  let income = 0;
  let costs = 0;
  // Each account records a split for itself, but the combined shares split only once.
  const splits = new Map<string, string>();
  for (const one of transactions) {
    let outside = 0;
    switch (one.kind) {
      case 'deposit':
        outside = one.amount;
        break;
      case 'withdrawal':
        outside = -one.amount;
        break;
      case 'dividend':
      case 'interest':
        income += one.amount;
        break;
      case 'fee':
        costs += one.amount;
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
        else outside = sign * one.marketValue;
        price -= outside;
        break;
      }
      case 'buy':
      case 'reinvest':
      case 'sell': {
        const sign = one.kind === 'sell' ? -1 : 1;
        shares.set(one.symbol, (shares.get(one.symbol) ?? 0) + sign * one.quantity);
        const fees = one.fees ?? 0;
        // An amount given in place of a purchase price already includes the fees.
        price -= sign * (one.price ? one.quantity * one.price : (one.amount ?? 0) - fees);
        costs += fees;
        break;
      }
    }
    if (outside !== 0) {
      outsideMoney += outside;
      flows.push({ day: one.date, amount: -outside });
    }
  }

  const actual = new Map(Object.entries(to.shares));
  const symbols = new Set([...shares.keys(), ...actual.keys()]);
  const sharesMatch = Array.from(symbols).every((symbol) =>
    close(actual.get(symbol) ?? 0, shares.get(symbol) ?? 0, 1e-6),
  );
  return { outsideMoney, price, income, costs, sharesMatch, missingValue };
}

function unavailable(days: Day[], reason: string) {
  return { days, reason, afterCosts: null, beforeCosts: null, moneyWeightedPerYear: null, gain: null, costs: null };
}

/** Whole-account returns, with outside money invested from the start of each interval. */
export function accountReturn(input: { observations: readonly Observation[]; transactions: readonly Transaction[] }) {
  const observations = input.observations.toSorted((a, b) => a.day.localeCompare(b.day));
  const transactions = input.transactions.toSorted((a, b) => a.date.localeCompare(b.date));
  if (transactions.some((one) => (one.currency ?? 'USD') !== 'USD' || one.kind === 'exchange')) {
    throw new Error('Account returns require USD transactions');
  }
  let from = observations[0];
  if (!from || observations.length < 2) return unavailable([], 'Need at least two observations');

  const days: Day[] = [];
  const flows: Flow[] = [];
  if (from.cash !== null) flows.push({ day: from.day, amount: -(from.holdings + from.cash) });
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
    const change = changes(from, to, through(to.day), flows);
    const { outsideMoney, price, income, sharesMatch } = change;
    const day: Day = {
      to: to.day,
      outsideMoney,
      price: null,
      return: null,
      income,
      costs: change.costs,
      addsUp: false,
    };
    days.push(day);
    if (from.cash === null || to.cash === null || from.cashFrom !== to.cashFrom) {
      day.income = null;
      day.costs = null;
      reason ??= from.cashFrom !== to.cashFrom ? `${to.day} cash source changed` : `${to.day} cash unknown`;
    } else {
      const opening = from.holdings + from.cash;
      const closing = to.holdings + to.cash;
      const base = opening + outsideMoney;
      if (change.missingValue) reason ??= `${to.day} shares transferred without market value`;
      else if (!sharesMatch) reason ??= `${to.day} shares do not add up`;
      else if (!close(closing, base + price + income - change.costs, 0.01))
        reason ??= `${to.day} value does not add up`;
      else {
        day.addsUp = true;
        day.price = price;
      }
      if (day.addsUp && base <= 0) reason ??= `${to.day} starting value with outside money is zero or less`;
      else if (day.addsUp) {
        day.return = closing / base - 1;
        after *= closing / base;
        before *= (closing + change.costs) / base;
        gain += closing - base;
        costs += change.costs;
      }
    }
    from = to;
  }
  if (reason !== null) return unavailable(days, reason);
  if (from.cash !== null) flows.push({ day: from.day, amount: from.holdings + from.cash });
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
