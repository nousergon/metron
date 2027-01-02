/** Changing amounts into dollars at the rate of their own day. */
import type { ClosedLot } from '../core/lots.ts';

export type RatesByDay = Readonly<Record<string, Readonly<Record<string, number>>>>;

export type ClosedInDollars = Omit<ClosedLot, 'proceeds' | 'cost' | 'gain'> & {
  proceeds: number | null;
  cost: number | null;
  gain: number | null;
};

/** A broker may not say what a sale brought. */
type Sold = Omit<ClosedLot, 'proceeds'> & { proceeds: number | null };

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

/** Each sold lot with its proceeds, cost and gain in dollars, at the rate of the day of each. */
export function closedInDollars(closed: readonly Sold[], ratesByDay: RatesByDay): ClosedInDollars[] {
  return closed.map((lot) => {
    const proceedsRate = rateOn(ratesByDay, lot.currency, lot.closed);
    const costRate = lot.acquired === null ? null : rateOn(ratesByDay, lot.currency, lot.acquired);
    const proceeds = lot.proceeds === null || proceedsRate === null ? null : lot.proceeds * proceedsRate;
    const cost = lot.cost === null || costRate === null ? null : lot.cost * costRate;
    const gain = lot.gain === null || proceeds === null || cost === null ? null : proceeds - cost;
    return { ...lot, proceeds, cost, gain };
  });
}
