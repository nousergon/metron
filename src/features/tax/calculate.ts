import { sameShares } from '../../core/broker-lots.ts';
import { type Lots, lots, positions } from '../../core/lots.ts';
import { pricesNow } from '../../core/prices-now.ts';
import { figure } from '../../parts/figures.ts';
import { valuation } from '../../parts/positions.ts';
import { income } from '../../tax/income.ts';
import { openInDollars } from '../../tax/open-lots.ts';
import type { TaxProps } from './feature.ts';

type Input = Omit<TaxProps, 'query'>;

const keyOf = ({ account, symbol }: { account: string; symbol: string }) => JSON.stringify([account, symbol]);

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
  { holdings, history: { transactions, ratesByDay } }: Input,
  { today, securityRows }: ReturnType<typeof valuation>,
  { open }: Lots,
) {
  const currencies = new Map<string, string>();
  for (const one of transactions) {
    if (one.kind === 'buy' || one.kind === 'reinvest' || one.kind === 'transfer-in') {
      currencies.set(keyOf(one), one.currency);
    }
  }
  const priced = securityRows(holdings).map(({ localPrice }, i) => ({ holding: holdings[i], price: localPrice }));
  // A broker's own price can differ from account to account.
  const parts = [...Map.groupBy(open, (lot) => lot.account)].map(([account, own]) => {
    const prices: Record<string, number> = {};
    for (const { holding, price } of priced) {
      // A price in another currency than that of the purchase would be a wrong gain.
      if (holding?.account === account && price != null && currencies.get(keyOf(holding)) === holding.currency) {
        prices[holding.symbol] = price;
      }
    }
    return openInDollars({
      lots: own.map((lot) => ({ ...lot, currency: currencies.get(keyOf(lot)) ?? '' })),
      taxableAccounts: [account],
      prices,
      ratesByDay,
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
    const amount = parts.reduce((sum, part) => sum + part[field], 0);
    return figure(
      leftOut && leftOut === rows.length ? null : amount * sign,
      'No open lot has a known gain.',
      leftOut ? 'Incomplete: lots are left out.' : undefined,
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
    open: openGains({ ...data, history }, priced, book),
    unmatched: unmatched(book, holdings, today),
  };
}

type Result = ReturnType<typeof calculate>;
export type Year = Result['years'][number];
export type OpenLot = Result['open']['lots'][number];
