import { type ClosedLot, type Lots, lots } from '../../core/lots.ts';
import { pricesNow } from '../../core/prices-now.ts';
import { valuation } from '../../parts/positions.ts';
import { type ClosedInDollars, closedInDollars } from '../../tax/dollars.ts';
import { income } from '../../tax/income.ts';
import type { TaxProps } from './feature.ts';

type Input = Omit<TaxProps, 'query'>;

/** `lots` has no sale of a symbol of which more was sold than the transactions explain. They are here, without a cost. */
function soldLots(transactions: Input['history']['transactions'], { closed, incomplete }: Lots): ClosedLot[] {
  const unexplained = transactions.flatMap((one) => {
    if (
      one.kind !== 'sell' ||
      !incomplete.some(({ account, symbol }) => one.account === account && one.symbol === symbol)
    )
      return [];
    const { account, symbol, currency, quantity, price, fees } = one;
    const proceeds = quantity * price - (fees ?? 0);
    const unknown = { acquired: null, cost: null, gain: null, term: 'unknown' } as const;
    return [{ account, symbol, currency, closed: one.date, quantity, proceeds, ...unknown }];
  });
  return [...closed, ...unexplained];
}

/** Whole cents, a half away from zero. 1.005 times 100 is 100.49999999999999, so the last digits go first. */
function inCents(dollars: number) {
  return (Math.sign(dollars) * Math.round(Number((Math.abs(dollars) * 100).toPrecision(12)))) / 100;
}

/**
 * The lots of one year and term as they are shown: the gains add up to the cents of the whole, so no fee is lost or
 * counted twice. A lot takes the cents by which the sum of it and those before it is more than that of those before.
 */
function shownInCents(lots: readonly ClosedInDollars[]): ClosedInDollars[] {
  let before = 0;
  return lots.map((lot) => {
    const proceeds = lot.proceeds === null ? null : inCents(lot.proceeds);
    if (lot.gain === null || proceeds === null) {
      return { ...lot, proceeds, cost: lot.cost === null ? null : inCents(lot.cost) };
    }
    const gain = inCents(inCents(before + lot.gain) - inCents(before));
    before += lot.gain;
    return { ...lot, proceeds, gain, cost: inCents(proceeds - gain) };
  });
}

/** The accounts are the taxable ones, which the frame has chosen. */
export function calculate({ history, market }: Input) {
  const { today } = valuation(market, pricesNow(market));
  const transactions = history.transactions.filter((one) => one.date <= today);
  const closed = soldLots(transactions, lots(transactions));
  const { ratesByDay } = history;
  const { years, leftOut } = income({ transactions, ratesByDay, taxDeferredAccounts: [], closed });
  const groups = Map.groupBy(closedInDollars(closed, ratesByDay), (lot) => lot.closed.slice(0, 4) + lot.term);
  const sold = [...groups.values()]
    .flatMap(shownInCents)
    .sort((a, b) => b.closed.localeCompare(a.closed) || a.symbol.localeCompare(b.symbol));
  const soFar = (year: string) => year === today.slice(0, 4);
  return {
    years: years.map((one) => ({
      ...one,
      shortTerm: inCents(one.shortTerm),
      longTerm: inCents(one.longTerm),
      soFar: soFar(String(one.year)),
    })),
    leftOut,
    withoutTransactions: !transactions.length,
    sold: [...Map.groupBy(sold, (lot) => lot.closed.slice(0, 4))].map(([year, rows]) => ({
      year,
      soFar: soFar(year),
      rows,
      unknown: rows.filter((lot) => lot.gain === null).length,
    })),
  };
}

type Result = ReturnType<typeof calculate>;
export type Year = Result['years'][number];
export type SoldLots = Result['sold'][number];
