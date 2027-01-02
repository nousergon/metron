/** Changing amounts into dollars at the rate of their own day. */
import type { ClosedLot } from '../core/lots.ts';

export type RatesByDay = Readonly<Record<string, Readonly<Record<string, number>>>>;

export type ClosedInDollars = Omit<ClosedLot, 'proceeds' | 'cost' | 'gain'> & {
  proceeds: number | null;
  cost: number | null;
  gain: number | null;
};

/** The last rate on or before `day`. Dollars are one. Without a rate there is null, never one and never a later day. */
export function rateOn(ratesByDay: RatesByDay, currency: string, day: string): number | null {
  if (currency === 'USD') return 1;
  const rates = ratesByDay[currency];
  if (rates === undefined) return null;
  let latest: string | undefined;
  for (const rateDay of Object.keys(rates)) {
    if (rateDay <= day && (latest === undefined || rateDay > latest)) latest = rateDay;
  }
  if (latest === undefined) return null;
  const rate = rates[latest];
  return rate === undefined ? null : rate;
}

/**
 * Each sold lot with its proceeds, cost and gain in dollars, at the rate of the day of each, in whole cents. A lot
 * gets what the running total of its sale or its purchase grew by, so the parts add up to what was paid, whichever
 * years and terms they fall in.
 */
export function closedInDollars(closed: readonly ClosedLot[], ratesByDay: RatesByDay): ClosedInDollars[] {
  const totals = new Map<string, number>();
  function cents(side: 'sale' | 'purchase', lot: ClosedLot, day: string | null, amount: number | null): number | null {
    const rate = day === null ? null : rateOn(ratesByDay, lot.currency, day);
    if (amount === null || rate === null) return null;
    const key = JSON.stringify([side, lot.account, lot.symbol, lot.currency, day]);
    const before = totals.get(key) ?? 0;
    const after = before + amount * rate * 100;
    totals.set(key, after);
    return wholeCents(after) - wholeCents(before);
  }
  return closed.map((lot) => {
    const proceeds = cents('sale', lot, lot.closed, lot.proceeds);
    const cost = cents('purchase', lot, lot.acquired, lot.cost);
    const gain = lot.gain === null || proceeds === null || cost === null ? null : proceeds - cost;
    return { ...lot, proceeds: inDollars(proceeds), cost: inDollars(cost), gain: inDollars(gain) };
  });
}

/** Half a cent goes up, also where a product such as 1.005 * 100 falls just short of it. */
const wholeCents = (amount: number) => Math.round(Number(amount.toPrecision(12)));
const inDollars = (cents: number | null) => (cents === null ? null : cents / 100);
