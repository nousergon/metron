import { lots } from '../../core/lots.ts';
import { pricesNow } from '../../core/prices-now.ts';
import { valuation } from '../../parts/positions.ts';
import { income } from '../../tax/income.ts';
import type { TaxProps } from './feature.ts';

type Input = Omit<TaxProps, 'query'>;

const pageSize = 50;

/** One page of them, the newest first. A page that doesn't exist is the last one. */
export function transactionPage(
  transactions: Input['portfolio']['transactions'],
  asked: string | readonly string[] = '1',
) {
  const pages = Math.max(1, Math.ceil(transactions.length / pageSize));
  const number = Number(asked);
  const page = Number.isInteger(number) && number >= 1 ? Math.min(number, pages) : pages;
  return { page, pages, rows: transactions.toReversed().slice((page - 1) * pageSize, page * pageSize) };
}

/** The accounts are the taxable ones, which the frame has chosen. */
export function calculate({ market, portfolio }: Input) {
  const { ratesByDay, deferredWithdrawals = [] } = portfolio;
  const { today } = valuation(market, pricesNow(market));
  const past = ({ date }: { date: string }) => date <= today;
  const transactions = portfolio.transactions.filter(past);
  const { closed, incomplete } = lots(transactions);
  const { years, leftOut } = income({
    transactions: [...transactions, ...deferredWithdrawals.filter(past)],
    ratesByDay,
    taxDeferredAccounts: deferredWithdrawals.map((one) => one.account),
    closed,
  });
  // More was sold than the transactions explain: `lots` then has none of the sales of that symbol.
  const unexplained = transactions.filter(
    (one) =>
      one.kind === 'sell' && incomplete.some(({ account, symbol }) => one.account === account && one.symbol === symbol),
  );
  return {
    years: years.map((one) => ({ ...one, soFar: String(one.year) === today.slice(0, 4) })),
    leftOut: leftOut + unexplained.length,
    transactions,
  };
}

export type Year = ReturnType<typeof calculate>['years'][number];
