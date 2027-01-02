/** What a span of days brought: start, money from outside, gain, end, and the returns. */
import { accountReturn, type Observation, rateOn } from './account-return.ts';
import { returns } from './returns.ts';
import type { Transaction } from './transactions.ts';

export type RatesByDay = Readonly<Record<string, Readonly<Record<string, number>>>>;

export type ResultsInput = {
  observations: readonly Observation[];
  transactions: readonly Transaction[];
  ratesByDay?: RatesByDay;
};

export type PeriodInput = ResultsInput & {
  from: string;
  to: string;
};

export type PeriodResult = {
  from: string;
  to: string;
  start: number | null;
  outsideMoney: number;
  /** Which of that money or those shares has no known value in dollars, or null. Apart from `reason`. */
  outsideReason: string | null;
  gain: number | null;
  end: number | null;
  costs: number | null;
  afterCosts: number | null;
  afterCostsPerYear: number | null;
  beforeCosts: number | null;
  moneyWeighted: number | null;
  moneyWeightedPerYear: number | null;
  holdingsAlone: number | null;
  reason: string | null;
};

export type YearResult = PeriodResult & {
  year: number;
};

const DAY_MS = 86_400_000;

function daysBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / DAY_MS;
}

function close(actual: number, expected: number, tolerance: number): boolean {
  return Math.abs(actual - expected) <= tolerance + 1e-12 * Math.max(Math.abs(actual), Math.abs(expected));
}

function perYear(value: number | null, days: number): number | null {
  if (value === null || days < 30) return null;
  const result = (1 + value) ** (365 / days) - 1;
  return Number.isFinite(result) ? result : null;
}

function finite(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function accountOf(
  input: ResultsInput,
  observations: readonly Observation[],
  from: string,
  to: string,
): ReturnType<typeof accountReturn> {
  const transactions = input.transactions.filter((one) => one.date > from && one.date <= to);
  const forwarded = {
    observations,
    transactions,
    ...(input.ratesByDay === undefined ? {} : { ratesByDay: input.ratesByDay }),
  };
  return accountReturn(forwarded);
}

/** The return of the holdings alone, with shares bought, sold or moved treated as outside money. */
function holdingsAlone(
  observations: readonly Observation[],
  transactions: readonly Transaction[],
  rates: RatesByDay = {},
): number | null {
  const first = observations[0];
  if (!first) return null;
  const sorted = transactions.toSorted((a, b) => a.date.localeCompare(b.date));
  const points = [{ day: first.day, value: first.holdings, flow: 0 }];
  const splits = new Map<string, string>();

  for (let index = 1; index < observations.length; index++) {
    const before = observations[index - 1];
    const after = observations[index];
    if (!before || !after) continue;
    const shares = new Map(Object.entries(before.shares));
    let flow = 0;

    for (const one of sorted) {
      if (one.date <= before.day || one.date > after.day) continue;
      switch (one.kind) {
        case 'buy':
        case 'reinvest':
        case 'sell':
        case 'transfer-in':
        case 'transfer-out': {
          const rate = rateOn(rates, one.currency ?? 'USD', one.date);
          if (rate === null) return null;
          const sign = one.kind === 'sell' || one.kind === 'transfer-out' ? -1 : 1;
          shares.set(one.symbol, (shares.get(one.symbol) ?? 0) + sign * one.quantity);
          if (one.kind === 'transfer-in' || one.kind === 'transfer-out') {
            if (one.marketValue === undefined || one.marketValue === null) return null;
            flow += sign * one.marketValue * rate;
          } else {
            const fees = one.fees ?? 0;
            const value = one.price ? one.quantity * one.price : (one.amount ?? 0) - fees;
            flow += sign * value * rate;
          }
          break;
        }
        case 'split': {
          const split = JSON.stringify([one.date, one.symbol, one.ratio]);
          const account = splits.get(split) ?? one.account;
          splits.set(split, account);
          if (account === one.account) shares.set(one.symbol, (shares.get(one.symbol) ?? 0) * one.ratio);
          break;
        }
        default:
          break;
      }
    }

    const actual = new Map(Object.entries(after.shares));
    const symbols = new Set([...shares.keys(), ...actual.keys()]);
    for (const symbol of symbols) {
      if (!close(actual.get(symbol) ?? 0, shares.get(symbol) ?? 0, 1e-6)) return null;
    }
    points.push({ day: after.day, value: after.holdings, flow });
  }

  return returns(points).timeWeighted;
}

/** What a span from one evening to another brought. */
export function overPeriod(input: PeriodInput): PeriodResult | null {
  const { from, to } = input;
  if (from === to) return null;
  const observations = input.observations.toSorted((a, b) => a.day.localeCompare(b.day));
  const fromIndex = observations.findIndex((one) => one.day === from);
  const toIndex = observations.findLastIndex((one) => one.day === to);
  if (fromIndex < 0 || toIndex < 0 || fromIndex >= toIndex) return null;
  const selected = observations.slice(fromIndex, toIndex + 1);
  const first = selected[0];
  const last = selected[selected.length - 1];
  if (!first || !last) return null;

  const account = accountOf(input, selected, from, to);
  const outsideMoney = account.days.reduce((sum, day) => sum + day.outsideMoney, 0);
  const start = first.cash === null ? null : first.holdings + first.cash;
  const end = last.cash === null ? null : last.holdings + last.cash;
  const days = daysBetween(from, to);
  const rate = account.moneyWeightedPerYear;
  const moneyWeighted = rate === null ? null : finite((1 + rate) ** (days / 365) - 1);

  return {
    from,
    to,
    start,
    outsideMoney,
    outsideReason: account.days.find((day) => day.outsideReason !== null)?.outsideReason ?? null,
    gain: account.gain,
    end,
    costs: account.costs,
    afterCosts: account.afterCosts,
    afterCostsPerYear: perYear(account.afterCosts, days),
    beforeCosts: account.beforeCosts,
    moneyWeighted,
    moneyWeightedPerYear: days < 30 ? null : rate,
    holdingsAlone: holdingsAlone(selected, input.transactions, input.ratesByDay),
    reason: account.reason,
  };
}

/** Each calendar year with a day of its own, newest first. */
export function byYear(input: ResultsInput): { years: YearResult[] } {
  const observations = input.observations.toSorted((a, b) => a.day.localeCompare(b.day));
  const first = observations[0];
  if (!first) return { years: [] };

  const years: number[] = [];
  const seen = new Set<number>();
  for (const one of observations) {
    const year = Number(one.day.slice(0, 4));
    if (!seen.has(year)) {
      seen.add(year);
      years.push(year);
    }
  }
  years.sort((a, b) => b - a);

  const results: YearResult[] = [];
  for (const year of years) {
    const own = observations.filter((one) => Number(one.day.slice(0, 4)) === year);
    const to = own.at(-1)?.day;
    if (to === undefined) continue;
    let from = first.day;
    for (const one of observations) {
      if (one.day < `${year}-01-01`) from = one.day;
      else break;
    }
    const result = overPeriod({ ...input, from, to });
    if (result !== null) results.push({ year, ...result });
  }
  return { years: results };
}

/** The longest span up to the newest evening in which every day adds up. */
export function since(input: ResultsInput): { since: PeriodResult | null } {
  const observations = input.observations.toSorted((a, b) => a.day.localeCompare(b.day));
  const first = observations[0];
  const last = observations.at(-1);
  if (!first || !last || observations.length < 2) return { since: null };

  const account = accountOf(input, observations, first.day, last.day);
  const newest = account.days.at(-1);
  if (!newest?.addsUp) return { since: null };

  let startIndex = 0;
  for (const [index, day] of account.days.entries()) {
    if (!day.addsUp) startIndex = index + 1;
  }
  const from = observations[startIndex]?.day;
  if (from === undefined) return { since: null };
  return { since: overPeriod({ ...input, from, to: last.day }) };
}
