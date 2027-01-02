import { funds } from '../attribution/span.ts';
import type { Observation } from '../core/account-return.ts';
import { fromStatement } from '../core/broker-lots.ts';
import type { Facts } from '../core/company.ts';
import { dayReturn, type PriceRow } from '../core/growth.ts';
import { lots, positions } from '../core/lots.ts';
import type { PricesNowInput, PricesNowResult, QuoteNow } from '../core/prices-now.ts';
import type { Transaction } from '../core/transactions.ts';
import { type Close, values } from '../core/values.ts';

export const indexFunds = [
  { symbol: 'DIA', name: 'Dow' },
  { symbol: 'SPY', name: 'S&P 500' },
  { symbol: 'ONEQ', name: 'Nasdaq Composite' },
  { symbol: 'QQQ', name: 'Nasdaq 100' },
  { symbol: 'IWM', name: 'Russell 2000' },
].map((fund) => ({ ...fund, currency: 'USD' }));

/** One fund for each style whose part in the risk is measured. */
export const factorFunds = [
  { symbol: 'MTUM', name: 'Momentum' },
  { symbol: 'QUAL', name: 'Quality' },
  { symbol: 'USMV', name: 'Low volatility' },
  { symbol: 'VLUE', name: 'Value' },
  { symbol: 'SIZE', name: 'Smaller companies' },
].map((fund) => ({ ...fund, currency: 'USD' }));

/** One fund for each of the eleven sectors. */
export const sectorFunds = Object.entries(funds).map(([symbol, [name]]) => ({ symbol, name, currency: 'USD' }));

const securities = [
  { account: 'ZQ1', symbol: 'ZQA', kind: 'stock', sector: 'Technology', currency: 'USD', price: 50 },
  { account: 'ZQ1', symbol: 'ZQB', kind: 'bond', currency: 'USD', price: 100 },
  { account: 'ZQ1', symbol: 'ZQC', kind: 'stock', sector: 'Industrials', currency: 'SEK', price: 300 },
  { account: 'ZQ2', symbol: 'ZQD', kind: 'stock', sector: 'Healthcare', currency: 'USD', price: 80 },
  { account: 'ZQ2', symbol: 'ZQE', name: 'ZQ Index Fund', kind: 'fund', currency: 'USD', price: 25 },
  { account: 'ZQ3', symbol: 'ZQF', kind: 'stock', sector: 'Energy', currency: 'USD', price: 40 },
];

function report(shares: number, earnings: number): Facts {
  const balance = { end: '2029-12-31', filed: '2030-01-02', form: '10-K', unit: 'USD' };
  const year = { ...balance, start: '2029-01-01' };
  const previous = { ...year, start: '2028-01-01', end: '2028-12-31' };
  return [
    { ...balance, concept: 'dei:EntityCommonStockSharesOutstanding', unit: 'shares', value: shares },
    { ...balance, concept: 'us-gaap:StockholdersEquity', value: 900_000_000 },
    { ...balance, concept: 'us-gaap:Assets', value: 2_000_000_000 },
    { ...balance, concept: 'us-gaap:AssetsCurrent', value: 500_000_000 },
    { ...balance, concept: 'us-gaap:LiabilitiesCurrent', value: 200_000_000 },
    { ...balance, concept: 'us-gaap:InventoryNet', value: 100_000_000 },
    { ...balance, concept: 'us-gaap:CashAndCashEquivalentsAtCarryingValue', value: 300_000_000 },
    { ...balance, concept: 'us-gaap:LongTermDebtNoncurrent', value: 500_000_000 },
    { ...year, concept: 'us-gaap:EarningsPerShareDiluted', unit: 'USD/shares', value: earnings },
    { ...previous, concept: 'us-gaap:EarningsPerShareDiluted', unit: 'USD/shares', value: 2 },
    { ...year, concept: 'us-gaap:Revenues', value: 1_000_000_000 },
    { ...previous, concept: 'us-gaap:Revenues', value: 800_000_000 },
    { ...year, concept: 'us-gaap:GrossProfit', value: 600_000_000 },
    { ...year, concept: 'us-gaap:OperatingIncomeLoss', value: 400_000_000 },
    { ...year, concept: 'us-gaap:DepreciationAndAmortization', value: 100_000_000 },
    { ...year, concept: 'us-gaap:NetIncomeLoss', value: shares * earnings },
    { ...year, concept: 'us-gaap:NetCashProvidedByUsedInOperatingActivities', value: 300_000_000 },
    { ...year, concept: 'us-gaap:PaymentsToAcquirePropertyPlantAndEquipment', value: 100_000_000 },
  ];
}

/** The lots of each account whose broker lists none. Without `holdings` nothing says what is held. */
export function ownLots(
  accounts: readonly string[],
  transactions: readonly Transaction[],
  holdings?: readonly { account: string; symbol: string; quantity: number; currency: string }[],
) {
  const of = <T extends { account: string }>(rows: readonly T[], id: string) =>
    rows.filter((one) => one.account === id);
  return Object.fromEntries(
    accounts.map((id) => {
      const rows = of(holdings ?? [], id).map((one) => ({ ...one, cost: null, value: null }));
      const lists = {
        holdings: { complete: holdings !== undefined, rows },
        openLots: { complete: false, rows: [] },
        closedLots: [],
      };
      return [id, fromStatement({ ...lists, account: { id }, transactions: of(transactions, id) })];
    }),
  );
}

function portfolio(seed: number) {
  const taxTypes = { ZQ1: 'taxable', ZQ2: 'taxable', ZQ3: 'free' } as const;
  const observations: Record<string, Observation<Record<string, number>>[]> = Object.fromEntries(
    Object.keys(taxTypes).map((account) => [account, []]),
  );
  const accounts: Record<string, Observation<number>[]> = Object.fromEntries(
    Object.entries(taxTypes)
      .filter(([, type]) => type === 'taxable')
      .map(([account]) => [account, []]),
  );
  const transactions: Transaction[] = [];
  const closes: Record<string, Close> = {};
  const histories: Record<string, Close[]> = {};
  const indexHistory: PriceRow[] = [];
  const rates = { SEK: 0.1 };
  const ratesByDay: { SEK: Record<string, number> } = { SEK: {} };
  // The broker sees these shares from this evening on, but the statement omits their arrival.
  const missing: Transaction = {
    kind: 'transfer-in',
    date: '2028-01-05',
    account: 'ZQ1',
    symbol: 'ZQB',
    currency: 'USD',
    quantity: 1,
    marketValue: 100,
  };
  const events: Transaction[] = [
    missing,
    { kind: 'sell', date: '2028-06-15', account: 'ZQ1', symbol: 'ZQA', currency: 'USD', quantity: 1, price: 60 },
    { kind: 'sell', date: '2028-09-15', account: 'ZQ2', symbol: 'ZQD', currency: 'USD', quantity: 1, price: 70 },
    { kind: 'sell', date: '2029-03-15', account: 'ZQ1', symbol: 'ZQA', currency: 'USD', quantity: 1, price: 60 },
    {
      kind: 'transfer-in',
      date: '2029-04-10',
      account: 'ZQ2',
      symbol: 'ZQD',
      currency: 'USD',
      quantity: 1,
      marketValue: 80,
    },
    { kind: 'dividend', date: '2029-06-15', account: 'ZQ3', symbol: 'ZQF', currency: 'USD', amount: 5 },
    { kind: 'withdrawal', date: '2029-07-10', account: 'ZQ3', currency: 'USD', amount: 100 },
  ];
  let book = lots(transactions);

  function holdings(day: string) {
    return positions(book, day).map(({ account, symbol, shares, cost }) => {
      const security = securities.find((one) => one.symbol === symbol);
      if (!security) throw new Error('Unknown sample holding');
      const { currency, kind, name, price } = security;
      const broker = kind === 'fund' ? { brokerValue: price * shares, brokerDay: day } : {};
      return { account, symbol, quantity: shares, cost, currency, kind, name, ...broker };
    });
  }

  let all: ReturnType<typeof holdings> = [];
  for (let time = Date.UTC(2028, 0, 1); time < Date.UTC(2030, 0, 1); time += 86_400_000) {
    const date = new Date(time);
    const day = date.toISOString().slice(0, 10);
    const trading = date.getUTCDay() > 0 && date.getUTCDay() < 6;
    for (const { symbol, kind, price } of securities) {
      if (kind === 'fund') continue;
      if (!trading) {
        closes[symbol] ??= { day, close: price };
        continue;
      }
      seed = (seed * 16807) % 2147483647;
      const close = (closes[symbol]?.close ?? price) * (0.99 + (0.02 * seed) / 2147483647);
      closes[symbol] = { close, day };
      histories[symbol] ??= [];
      histories[symbol].push(closes[symbol]);
    }
    ratesByDay.SEK[day] = rates.SEK;
    if (trading) {
      const firstOfMonth = indexHistory.at(-1)?.day.slice(0, 7) !== day.slice(0, 7);
      const pays = firstOfMonth && date.getUTCMonth() % 3 === 2;
      indexHistory.push({ day, close: 90 + Math.sin(indexHistory.length), ...(pays && { dividend: 1 }) });
    }
    const before = transactions.length;
    if (day.endsWith('-01')) {
      for (const account of Object.keys(observations)) {
        transactions.push({ kind: 'deposit', account, date: day, currency: 'USD', amount: 500 });
      }
      for (const { account, symbol, currency, price } of securities) {
        if (currency === 'SEK') {
          if (before !== 0) continue;
          const toAmount = 500;
          transactions.push({
            kind: 'exchange',
            account,
            date: day,
            currency: 'USD',
            amount: toAmount * rates.SEK,
            toCurrency: currency,
            toAmount,
          });
        }
        transactions.push({ kind: 'buy', account, symbol, date: day, currency, quantity: 1, price });
      }
    }
    transactions.push(...events.filter((one) => one.date === day));
    if (transactions.length !== before) book = lots(transactions);

    all = holdings(day);
    for (const [account, evenings] of Object.entries(observations)) {
      const held = all.filter((one) => one.account === account);
      const dollars = book.cash[account];
      if (dollars === undefined) throw new Error('Missing sample cash');
      const cash = { USD: dollars, ...book.otherCash[account] };
      const { total } = values({ holdings: held, closes, rates });
      if (total.withoutPrice.length || total.withoutRate.length) throw new Error('Incomplete sample valuation');
      const evening = {
        day,
        holdings: total.value,
        shares: Object.fromEntries(held.map((one) => [one.symbol, one.quantity])),
      };
      evenings.push({ ...evening, cash });
      // Holdings and About take dollar balances for the two taxable accounts.
      accounts[account]?.push({ ...evening, cash: dollars + (book.otherCash[account]?.SEK ?? 0) * rates.SEK });
    }
  }
  const statement = transactions.filter((one) => one !== missing);
  const tradingDays = indexHistory.map(({ day }) => day);
  const last = indexHistory.at(-1);
  const indexReturn = dayReturn(indexHistory, indexHistory.length - 1, true);
  const held = histories.ZQA;
  if (!held || !last || indexReturn === null) throw new Error('Missing sample index history');
  const stockReturn = dayReturn(held, held.length - 1, true);
  if (stockReturn === null) throw new Error('Missing sample member return');
  const weight = 0.5;
  const members = {
    day: last.day,
    rows: [
      { symbol: 'ZQA', weight, return: stockReturn },
      { symbol: 'ZQG', weight: 1 - weight, return: (indexReturn - weight * stockReturn) / (1 - weight) },
    ],
  };
  const sectorMembers = {
    day: last.day,
    rows: sectorFunds.map(({ name }, i) => ({ symbol: `ZQM${i}`, sector: name, weight: (i + 1) / 66 })),
  };
  const freshness = {
    tradingDays,
    sharesAsOf: { ZQ1: last.day, ZQ2: '2029-12-27', ZQ3: last.day },
  };
  const reports: Record<string, Facts | null> = { ZQA: report(50_000_000, 4), ZQD: report(60_000_000, 5) };
  return {
    reports,
    portfolio: {
      accounts: observations,
      transactions: statement,
      lots: ownLots(Object.keys(taxTypes), statement, all),
      ratesByDay,
      taxTypes,
      holdings: all,
      members,
      sectorMembers,
      securities: Object.fromEntries(
        securities.map(({ symbol, kind, sector = null }) => [symbol, { kind, sector }] as const),
      ),
      indexHistory,
    },
    holdings: all.filter(({ account }) => accounts[account]),
    history: { accounts, transactions: statement.filter(({ account }) => accounts[account]), ratesByDay },
    market: { closes, rates, histories, indexHistory },
    freshness,
  };
}

export function sampleAt(moment: PricesNowResult['state'], seed = 42) {
  const data = portfolio(seed);
  const { closes } = data.market;
  const day = '2030-01-02';
  const at = `${day}T10:58:00-05:00`;
  const time = { open: '11:00', closed: '17:00', late: '12:00' }[moment];
  const quotes: Record<string, QuoteNow> = {};
  const histories = { ...data.market.histories };
  for (const [i, { symbol }] of indexFunds.entries()) {
    histories[symbol] = data.market.indexHistory.map(({ day }, n) => ({ day, close: 50 + i + Math.sin(n + i) }));
  }
  for (const [i, { symbol }] of factorFunds.entries()) {
    histories[symbol] = data.market.indexHistory.map(({ day }, n) => ({ day, close: 50 + i + Math.sin(n * (i + 2)) }));
  }
  for (const [i, { symbol }] of sectorFunds.entries()) {
    histories[symbol] = data.market.indexHistory.map(({ day }, n) => ({ day, close: 60 + i + Math.sin(n + 2 * i) }));
  }
  for (const { symbol, currency } of [...securities, ...indexFunds]) {
    const close = histories[symbol]?.at(-1);
    if (!close) continue;
    const previous = close.close;
    const open = previous * 1.01;
    const last = open * 0.995;
    quotes[symbol] = { day, at, previous, open, last, currency };
    if (moment === 'closed') {
      histories[symbol] = [...(histories[symbol] ?? []), { day, close: last }];
    }
  }
  const prices: PricesNowInput = {
    now: `${day}T${time}:00-05:00`,
    indexQuote: { day, at, last: 100 },
    indexHistory: data.market.indexHistory,
    quotes,
    histories,
  };
  return { ...data, market: { closes, rates: data.market.rates, ...prices } };
}

export const sample = sampleAt('open');
