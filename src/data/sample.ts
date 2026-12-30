import type { Observation } from '../core/account-return.ts';
import type { Facts } from '../core/company.ts';
import { lots, positions } from '../core/lots.ts';
import type { PricesNowInput, PricesNowResult, QuoteNow } from '../core/prices-now.ts';
import type { Transaction } from '../core/transactions.ts';
import { type Close, values } from '../core/values.ts';

const securities = [
  { account: 'ZQ1', symbol: 'ZQA', kind: 'stock', currency: 'USD', price: 50 },
  { account: 'ZQ1', symbol: 'ZQB', kind: 'bond', currency: 'USD', price: 100 },
  { account: 'ZQ1', symbol: 'ZQC', kind: 'stock', currency: 'SEK', price: 300 },
  { account: 'ZQ2', symbol: 'ZQD', kind: 'stock', currency: 'USD', price: 80 },
  { account: 'ZQ2', symbol: 'ZQE', name: 'ZQ Index Fund', kind: 'fund', currency: 'USD', price: 25 },
];

export const indexFunds = [
  { symbol: 'DIA', name: 'Dow' },
  { symbol: 'SPY', name: 'S&P 500' },
  { symbol: 'ONEQ', name: 'Nasdaq Composite' },
  { symbol: 'QQQ', name: 'Nasdaq 100' },
  { symbol: 'IWM', name: 'Russell 2000' },
].map((fund) => ({ ...fund, currency: 'USD' }));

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

function portfolio() {
  const accounts: Record<string, Observation<number>[]> = { ZQ1: [], ZQ2: [] };
  const transactions: Transaction[] = [];
  const closes: Record<string, Close> = {};
  const histories: Record<string, Close[]> = {};
  const indexHistory: Close[] = [];
  const rates = { SEK: 0.1 };
  let seed = 42;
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
    const day = new Date(time).toISOString().slice(0, 10);
    for (const { symbol, kind, price } of securities) {
      if (kind === 'fund') continue;
      seed = (seed * 16807) % 2147483647;
      const close = (closes[symbol]?.close ?? price) * (0.99 + (0.02 * seed) / 2147483647);
      closes[symbol] = { close, day };
      histories[symbol] ??= [];
      histories[symbol].push(closes[symbol]);
    }
    indexHistory.push({ day, close: 90 + Math.sin(indexHistory.length) });
    if (day.endsWith('-01')) {
      for (const account of Object.keys(accounts)) {
        transactions.push({ kind: 'deposit', account, date: day, currency: 'USD', amount: 500 });
      }
      for (const { account, symbol, currency, price } of securities) {
        const paid = closes[symbol]?.close ?? price;
        if (currency === 'SEK') {
          transactions.push({
            kind: 'exchange',
            account,
            date: day,
            currency: 'USD',
            amount: paid * rates.SEK,
            toCurrency: currency,
            toAmount: paid,
          });
        }
        transactions.push({ kind: 'buy', account, symbol, date: day, currency, quantity: 1, price: paid });
      }
      book = lots(transactions);
    }

    all = holdings(day);
    for (const [account, evenings] of Object.entries(accounts)) {
      const held = all.filter((one) => one.account === account);
      evenings.push({
        day,
        cash: book.cash[account] ?? 0,
        holdings: values({ holdings: held, closes, rates }).total.value,
        shares: Object.fromEntries(held.map((one) => [one.symbol, one.quantity])),
      });
    }
  }
  for (const [i, { symbol }] of indexFunds.entries()) {
    histories[symbol] = indexHistory.map(({ day, close }) => ({ day, close: close - 10 * i }));
  }
  const ratesByDay = { SEK: { '2028-01-01': rates.SEK } };
  const freshness = {
    tradingDays: ['2029-12-27', '2029-12-28', '2029-12-31'],
    sharesAsOf: { ZQ1: '2029-12-31', ZQ2: '2029-12-27' },
  };
  const reports: Record<string, Facts | null> = { ZQA: report(50_000_000, 4), ZQD: report(60_000_000, 5) };
  return {
    reports,
    holdings: all,
    history: { accounts, transactions, ratesByDay },
    market: { closes, rates, histories, indexHistory },
    freshness,
  };
}

const data = portfolio();

export function sampleAt(moment: PricesNowResult['state']) {
  const { closes } = data.market;
  const day = '2030-01-02';
  const at = `${day}T10:58:00-05:00`;
  const time = { open: '11:00', closed: '17:00', late: '12:00' }[moment];
  const quotes: Record<string, QuoteNow> = {};
  const histories = { ...data.market.histories };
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
