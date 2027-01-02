import { lots } from '../../core/lots.ts';
import { pricesNow } from '../../core/prices-now.ts';
import { valuation } from '../../parts/positions.ts';
import { income } from '../../tax/income.ts';
import type { TaxProps } from './feature.ts';

/** The accounts are the taxable ones, which the frame has chosen. */
export function calculate({ history, market }: Omit<TaxProps, 'query'>) {
  const { today } = valuation(market, pricesNow(market));
  const { reported = history.transactions } = history;
  const transactions = reported.filter((one) => one.date <= today);
  const { closed, incomplete } = lots(transactions);
  const { years, leftOut } = income({ transactions, ratesByDay: history.ratesByDay, taxDeferredAccounts: [], closed });
  // More was sold than the transactions explain: `lots` then has none of the sales of that symbol.
  const unexplained = transactions.filter(
    (one) =>
      one.kind === 'sell' && incomplete.some(({ account, symbol }) => one.account === account && one.symbol === symbol),
  );
  return {
    years: years.map((one) => ({ ...one, soFar: String(one.year) === today.slice(0, 4) })),
    leftOut: leftOut + unexplained.length,
    withoutTransactions: !transactions.length,
  };
}

export type Year = ReturnType<typeof calculate>['years'][number];
