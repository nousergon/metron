import { sameShares } from '../../core/broker-lots.ts';
import { type Lots, lots, positions } from '../../core/lots.ts';
import { pricesNow } from '../../core/prices-now.ts';
import { figure } from '../../parts/figures.ts';
import { valuation } from '../../parts/positions.ts';
import { rateOn } from '../../tax/dollars.ts';
import { income } from '../../tax/income.ts';
import { type OpenLotInDollars, openInDollars } from '../../tax/open-lots.ts';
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

const cents = (amount: number) => Math.round(amount * 100);

/**
 * The lots in whole cents, so that what is shown adds up: a gain is the value less the cost, and the values of one
 * holding make the value of their shares together. A cent that is left over goes to one of the lots.
 */
function inCents(lots: readonly OpenLotInDollars[]) {
  const before = new Map<string, number>();
  return lots.map((lot) => {
    const key = JSON.stringify([lot.account, lot.symbol]);
    const start = before.get(key) ?? 0;
    const end = start + (lot.value ?? 0);
    before.set(key, end);
    const cost = lot.cost === null ? null : cents(lot.cost);
    const value = lot.value === null ? null : cents(end) - cents(start);
    const gain = lot.gain === null || cost === null || value === null ? null : value - cost;
    return { ...lot, cost, value, gain };
  });
}

/**
 * The lots still held, in dollars. The value of a share is the first page's own figure, so the two pages can't differ.
 * Only the cost is changed into dollars here, at the rate of the day of purchase.
 */
function openGains(
  { holdings, history }: Input,
  { today, securityRows }: ReturnType<typeof valuation>,
  { open }: Lots,
  missing: boolean,
) {
  const shown = securityRows(holdings);
  // A broker's own price can differ from account to account.
  const converted = [...Map.groupBy(open, (lot) => lot.account)].flatMap(([account, own]) => {
    const prices: Record<string, number> = {};
    for (const [i, { symbol, account: holder }] of holdings.entries()) {
      const price = shown[i]?.price;
      if (holder === account && typeof price === 'number') prices[symbol] = price;
    }
    const lots = own.map(({ currency, costPerShare, ...lot }) => {
      // Without a day, a cost in another currency has no rate.
      const rate = rateOn(history.ratesByDay, currency, lot.acquired ?? '');
      return {
        ...lot,
        currency: 'USD',
        costPerShare: rate === null || costPerShare === null ? null : costPerShare * rate,
      };
    });
    return openInDollars({ lots, taxableAccounts: [account], prices, ratesByDay: {}, day: today, withoutHistory: [] })
      .lots;
  });
  const rows = inCents(converted).sort(
    (a, b) =>
      a.symbol.localeCompare(b.symbol) ||
      Number(a.acquired === null) - Number(b.acquired === null) ||
      (a.acquired ?? '').localeCompare(b.acquired ?? '') ||
      a.account.localeCompare(b.account),
  );
  const leftOut = rows.filter((one) => one.gain === null).length;
  function total(counts: (lot: { term: OpenLotInDollars['term']; gain: number }) => boolean) {
    const amount = rows.reduce((sum, { term, gain }) => sum + (gain !== null && counts({ term, gain }) ? gain : 0), 0);
    const partial = leftOut > 0 || missing;
    return figure(
      partial && leftOut === rows.length ? null : amount / 100,
      'No open lot has a known gain.',
      partial ? 'Incomplete: lots are left out or missing.' : undefined,
    );
  }
  const dollars = (amount: number | null) => (amount === null ? null : amount / 100);
  return {
    lots: rows.map((one) => ({
      ...one,
      cost: dollars(one.cost),
      value: dollars(one.value),
      gain: dollars(one.gain),
    })),
    leftOut,
    withoutDay: rows.some((one) => one.acquired === null && one.gain !== null),
    gains: {
      total: total(() => true),
      shortTerm: total(({ term }) => term !== 'long'),
      longTerm: total(({ term }) => term === 'long'),
      losses: total(({ gain }) => gain < 0),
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
