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

// 1.005 times 100 is 100.49999999999999, so the last digits go before it is rounded.
const inCents = (dollars: number) => Math.round(Number((dollars * 100).toPrecision(15))) / 100;

/**
 * Each sold lot with its proceeds, cost and gain in dollars, at the rate of the day of each. They are in whole cents,
 * as on a broker's statement, so that the gains as shown add up to the year.
 */
export function closedInDollars(closed: readonly ClosedLot[], ratesByDay: RatesByDay): ClosedInDollars[] {
  return closed.map((lot) => {
    const proceedsRate = rateOn(ratesByDay, lot.currency, lot.closed);
    const costRate = lot.acquired === null ? null : rateOn(ratesByDay, lot.currency, lot.acquired);
    const proceeds = proceedsRate === null ? null : inCents(lot.proceeds * proceedsRate);
    const cost = lot.cost === null || costRate === null ? null : inCents(lot.cost * costRate);
    const gain = lot.gain === null || proceeds === null || cost === null ? null : inCents(proceeds - cost);
    return { ...lot, proceeds, cost, gain };
  });
}
