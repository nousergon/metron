import { sameShares } from '../../core/broker-lots.ts';
import { pricesNow } from '../../core/prices-now.ts';
import { valuation } from '../../parts/positions.ts';
import { closedInDollars } from '../../tax/dollars.ts';
import { income } from '../../tax/income.ts';
import { openInDollars } from '../../tax/open-lots.ts';
import type { TaxProps } from './feature.ts';

type Input = Omit<TaxProps, 'query'>;
type Sell = Extract<Input['portfolio']['transactions'][number], { kind: 'sell' }>;

const pageSize = 50;
export const noOpenGains = 'No open gains could be calculated.';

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
  const current = pricesNow(market);
  const { today, securityRows } = valuation(market, current);
  const past = ({ date }: { date: string }) => date <= today;
  const transactions = portfolio.transactions.filter(past);
  // `source` has made them: those that the broker lists, or those of the transactions up to today.
  const books = Object.entries(portfolio.lots);
  const closed = books.flatMap(([, one]) => one.closed);
  const incomplete = books.flatMap(([account, one]) => one.incomplete.map((symbol) => ({ account, symbol })));
  const open = books.flatMap(([, one]) => one.open);
  const gains = openInDollars({
    lots: open.sort(
      (a, b) =>
        a.symbol.localeCompare(b.symbol) ||
        a.account.localeCompare(b.account) ||
        (a.acquired ?? '9999').localeCompare(b.acquired ?? '9999'),
    ),
    taxableAccounts: Object.keys(portfolio.accounts),
    prices: Object.fromEntries(
      Object.entries(current.prices)
        .filter(([, { last }]) => Number.isFinite(last) && last > 0)
        .map(([symbol, { last }]) => [symbol, last]),
    ),
    ratesByDay,
    day: today,
    withoutHistory: [],
    held: portfolio.holdings,
  });
  const { years, leftOut } = income({
    transactions: [...transactions, ...deferredWithdrawals.filter(past)],
    ratesByDay,
    taxDeferredAccounts: deferredWithdrawals.map((one) => one.account),
    closed,
  });
  // A sale of a symbol with incomplete lots, on a day whose sold lots aren't as many shares, is in no year.
  const sharesOf = (rows: readonly { account: string; symbol: string; quantity: number }[], one: Sell) =>
    rows.reduce((sum, row) => sum + (row.account === one.account && row.symbol === one.symbol ? row.quantity : 0), 0);
  const sells = transactions.filter((one): one is Sell => one.kind === 'sell');
  const unexplained = sells.filter((one) => {
    if (!incomplete.some(({ account, symbol }) => one.account === account && one.symbol === symbol)) return false;
    const lots = closed.filter((lot) => lot.closed === one.date);
    return !sameShares(
      sharesOf(lots, one),
      sharesOf(
        sells.filter(({ date }) => date === one.date),
        one,
      ),
    );
  });
  // Whoever holds more or fewer shares than the lots say can't know which would go first.
  const positions = portfolio.holdings.map((holding) => {
    const { account, symbol, quantity } = holding;
    const book = Object.hasOwn(portfolio.lots, account) ? portfolio.lots[account] : undefined;
    const own = gains.lots.filter((one) => one.account === account && one.symbol === symbol);
    const doubtful = book?.incomplete.includes(symbol);
    const held = own.reduce((sum, one) => sum + one.quantity, 0);
    const [row] = securityRows([holding]);
    return {
      account,
      symbol,
      complete: !doubtful && sameShares(held, quantity),
      price: typeof row?.price === 'number' ? row.price : null,
      lots: own.map(({ acquired, quantity, cost }) => ({
        acquired,
        quantity,
        costPerShare: cost === null ? null : cost / quantity,
      })),
    };
  });
  const soFar = (year: number) => String(year) === today.slice(0, 4);
  // The newest sale is first, so the newest year is too.
  const known = closed.filter((lot): lot is typeof lot & { closed: string } => lot.closed !== null);
  const sales = closedInDollars(known, ratesByDay).sort((a, b) => b.closed.localeCompare(a.closed));
  const sold = Map.groupBy(sales, (lot) => Number(lot.closed.slice(0, 4)));
  const omitted = gains.withoutCost + gains.withoutPrice + gains.withoutRate;
  return {
    today,
    /** What the calculator can sell, in dollars: the cost at the rate of the purchase's day, the price at today's. */
    positions: positions.filter((one) => one.complete),
    withoutLots: positions.filter((one) => !one.complete),
    years: years.map((one) => ({ ...one, soFar: soFar(one.year) })),
    sold: Array.from(sold, ([year, rows]) => ({
      year,
      soFar: soFar(year),
      rows,
      unknown: rows.filter((lot) => lot.gain === null).length,
    })),
    leftOut: leftOut + unexplained.length,
    transactions,
    open: { ...gains, losses: 0 - gains.losses, omitted, known: gains.lots.length > omitted },
    incomplete,
  };
}

type Page = ReturnType<typeof calculate>;
export type Position = Page['positions'][number];
export type Year = Page['years'][number];
export type SoldInYear = Page['sold'][number];
