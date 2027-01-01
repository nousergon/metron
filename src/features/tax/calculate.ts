import { type ClosedLot, type Lots, lots } from '../../core/lots.ts';
import { pricesNow } from '../../core/prices-now.ts';
import { valuation } from '../../parts/positions.ts';
import { closedInDollars } from '../../tax/dollars.ts';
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

/** The accounts are the taxable ones, which the frame has chosen. */
export function calculate({ history, market }: Input) {
  const { today } = valuation(market, pricesNow(market));
  const transactions = history.transactions.filter((one) => one.date <= today);
  const closed = soldLots(transactions, lots(transactions));
  const { ratesByDay } = history;
  const { years, leftOut } = income({ transactions, ratesByDay, taxDeferredAccounts: [], closed });
  const sold = closedInDollars(closed, ratesByDay).sort(
    (a, b) => b.closed.localeCompare(a.closed) || a.symbol.localeCompare(b.symbol),
  );
  const soFar = (year: string) => year === today.slice(0, 4);
  return {
    years: years.map((one) => ({ ...one, soFar: soFar(String(one.year)) })),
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
