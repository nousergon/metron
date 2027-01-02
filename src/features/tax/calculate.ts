import { sameShares } from '../../core/broker-lots.ts';
import { lots } from '../../core/lots.ts';
import { pricesNow } from '../../core/prices-now.ts';
import { valuation } from '../../parts/positions.ts';
import { closedInDollars } from '../../tax/dollars.ts';
import { income } from '../../tax/income.ts';
import { openInDollars } from '../../tax/open-lots.ts';
import type { TaxProps } from './feature.ts';

type Input = Omit<TaxProps, 'query'>;

/** The accounts are the taxable ones, which the frame has chosen. */
export function calculate({ market, portfolio }: Input) {
  const { ratesByDay, deferredWithdrawals = [] } = portfolio;
  const current = pricesNow(market);
  const { today, securityRows } = valuation(market, current);
  const past = ({ date }: { date: string }) => date <= today;
  const transactions = portfolio.transactions.filter(past);
  const { open, closed, incomplete } = lots(transactions);
  // lots already orders by account and then by acquisition day.
  const gains = openInDollars({
    lots: open.sort((a, b) => a.symbol.localeCompare(b.symbol)),
    taxableAccounts: Object.keys(portfolio.accounts),
    prices: Object.fromEntries(
      Object.entries(current.prices)
        .filter(([, { last }]) => Number.isFinite(last) && last > 0)
        .map(([symbol, { last }]) => [symbol, last]),
    ),
    ratesByDay,
    day: today,
    withoutHistory: [],
  });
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
  // Whoever holds more or fewer shares than the lots say can't know which would go first.
  const positions = portfolio.holdings.flatMap((holding) => {
    const { account, symbol, quantity } = holding;
    if (!quantity) return [];
    const same = (one: { account: string; symbol: string }) => one.account === account && one.symbol === symbol;
    const own = gains.lots.filter(same);
    const shares = own.reduce((sum, one) => sum + one.quantity, 0);
    const { price, priceDay, note } = securityRows([holding])[0] ?? {};
    return {
      name: `${symbol} in ${account}`,
      complete: !incomplete.some(same) && sameShares(shares, quantity),
      price: typeof price === 'number' ? price : null,
      /** Which price it is: its day, and a broker's or a doubtful one is marked as on the first page. */
      priceNote: [...new Set([priceDay ?? 'Unknown price date', ...(note ? note.split(', ') : [])])].join(', '),
      lots: own.map(({ acquired, quantity, cost }) => ({
        acquired,
        quantity,
        costPerShare: cost === null ? null : cost / quantity,
      })),
    };
  });
  const soFar = (year: number) => String(year) === today.slice(0, 4);
  // The newest sale is first, so the newest year is too.
  const sales = closedInDollars(closed, ratesByDay).sort((a, b) => b.closed.localeCompare(a.closed));
  const sold = Map.groupBy(sales, (lot) => Number(lot.closed.slice(0, 4)));
  return {
    today,
    /** What can be sold, in dollars: the cost at the rate of the purchase's day, the price at today's. */
    positions: positions.filter((one) => one.complete),
    withoutLots: [...new Set(positions.filter((one) => !one.complete).map((one) => one.name))],
    years: years.map((one) => ({ ...one, soFar: soFar(one.year) })),
    sold: Array.from(sold, ([year, rows]) => ({
      year,
      soFar: soFar(year),
      rows,
      unknown: rows.filter((lot) => lot.gain === null).length,
    })),
    leftOut: leftOut + unexplained.length,
    transactions,
    open: { ...gains, losses: 0 - gains.losses },
    incomplete,
  };
}

type Page = ReturnType<typeof calculate>;
export type Position = Page['positions'][number];
export type Year = Page['years'][number];
export type SoldInYear = Page['sold'][number];
