import { sameShares } from '../../core/broker-lots.ts';
import { type Lots, lots, positions } from '../../core/lots.ts';
import { pricesNow } from '../../core/prices-now.ts';
import { rateOf } from '../../core/values.ts';
import { figure } from '../../parts/figures.ts';
import { valuation } from '../../parts/positions.ts';
import type { RatesByDay } from '../../tax/dollars.ts';
import { income } from '../../tax/income.ts';
import { openInDollars } from '../../tax/open-lots.ts';
import type { TaxProps } from './feature.ts';

type Input = Omit<TaxProps, 'query'>;

/** Holdings whose lots are not the shares held, as "ZQA (ZQ1)". */
function unmatched({ open }: Lots, holdings: Input['holdings'], today: string) {
  const rows = [
    ...positions({ open }, today).map(({ account, symbol, shares }) => ({ account, symbol, shares, held: 0 })),
    ...holdings.map(({ account, symbol, quantity }) => ({ account, symbol, shares: 0, held: quantity })),
  ];
  const sum = (list: typeof rows, field: 'shares' | 'held') => list.reduce((total, one) => total + one[field], 0);
  return [...Map.groupBy(rows, ({ account, symbol }) => `${symbol} (${account})`)]
    .filter(([, list]) => !sameShares(sum(list, 'shares'), sum(list, 'held')))
    .map(([name]) => name)
    .sort();
}

/** The lots still held at today's price, in dollars. */
function openGains(
  { holdings, market, history }: Input,
  { today, securityRows }: ReturnType<typeof valuation>,
  { open }: Lots,
  missing: boolean,
) {
  const priced = securityRows(holdings).map((row, i) => ({ holding: holdings[i], row }));
  const byDay: RatesByDay = history.ratesByDay;
  // A broker's own price can differ from account to account, and a price in another currency is no price for a lot.
  const groups = Map.groupBy(open, ({ account, currency }) => JSON.stringify([account, currency]));
  const parts = [...groups.values()].flatMap((own) => {
    const [first] = own;
    if (!first) return [];
    const { account, currency } = first;
    const prices: Record<string, number> = {};
    for (const { holding, row } of priced) {
      if (holding?.account === account && holding.currency === currency && row.localPrice != null) {
        prices[holding.symbol] = row.localPrice;
      }
    }
    // Today's value is at the rate of the first page, and unknown where that is.
    const rate = rateOf(currency, market.rates);
    return openInDollars({
      lots: own,
      taxableAccounts: [account],
      prices: rate === null ? {} : prices,
      ratesByDay: { ...byDay, [currency]: { ...byDay[currency], ...(rate !== null && { [today]: rate }) } },
      day: today,
      withoutHistory: [],
    });
  });
  const rows = parts
    .flatMap((part) => part.lots)
    .sort(
      (a, b) =>
        a.symbol.localeCompare(b.symbol) ||
        Number(a.acquired === null) - Number(b.acquired === null) ||
        (a.acquired ?? '').localeCompare(b.acquired ?? '') ||
        a.account.localeCompare(b.account),
    );
  const leftOut = rows.filter((one) => one.gain === null).length;
  function total(field: 'total' | 'shortTerm' | 'longTerm' | 'losses', sign = 1) {
    const amount = parts.reduce((sum, part) => sum + sign * part[field], 0);
    const partial = leftOut > 0 || missing;
    return figure(
      partial && leftOut === rows.length ? null : amount,
      'No open lot has a known gain.',
      partial ? 'Incomplete: lots are left out or missing.' : undefined,
    );
  }
  return {
    lots: rows,
    leftOut,
    withoutDay: rows.some((one) => one.acquired === null && one.gain !== null),
    gains: {
      total: total('total'),
      shortTerm: total('shortTerm'),
      longTerm: total('longTerm'),
      losses: total('losses', -1),
    },
  };
}

/** The accounts are the taxable ones, which the frame has chosen. */
export function calculate(data: Input) {
  const { holdings, market } = data;
  const priced = valuation(market, pricesNow(market));
  const { today } = priced;
  const transactions = data.history.transactions.filter((one) => one.date <= today);
  const history = { ...data.history, transactions };
  const book = lots(transactions);
  const wrong = unmatched(book, holdings, today);
  const { years, leftOut } = income({
    transactions,
    ratesByDay: history.ratesByDay,
    taxDeferredAccounts: [],
    closed: book.closed,
  });
  // More was sold than the transactions explain: `lots` then has none of the sales of that symbol.
  const unexplained = transactions.filter(
    (one) =>
      one.kind === 'sell' &&
      book.incomplete.some(({ account, symbol }) => one.account === account && one.symbol === symbol),
  );
  return {
    years: years.map((one) => ({ ...one, soFar: String(one.year) === today.slice(0, 4) })),
    leftOut: leftOut + unexplained.length,
    withoutTransactions: !transactions.length,
    open: openGains({ ...data, history }, priced, book, wrong.length > 0),
    unmatched: wrong,
  };
}

type Result = ReturnType<typeof calculate>;
export type Year = Result['years'][number];
export type OpenLot = Result['open']['lots'][number];
