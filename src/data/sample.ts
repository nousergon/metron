import type { Observation } from '../core/account-return.ts';
import { lots, positions } from '../core/lots.ts';
import type { PricesNowInput, PricesNowResult, QuoteNow } from '../core/prices-now.ts';
import type { Transaction } from '../core/transactions.ts';
import { type Close, values } from '../core/values.ts';

const securities = [
  { account: 'ZQ1', symbol: 'ZQA', kind: 'stock', currency: 'USD', price: 50 },
  { account: 'ZQ1', symbol: 'ZQB', kind: 'bond', currency: 'USD', price: 100 },
  { account: 'ZQ1', symbol: 'ZQC', kind: 'stock', currency: 'SEK', price: 300 },
  { account: 'ZQ2', symbol: 'ZQD', kind: 'stock', currency: 'USD', price: 80 },
  { account: 'ZQ2', symbol: 'ZQE', kind: 'fund', currency: 'USD', price: 25 },
];

function portfolio() {
  const accounts: Record<string, Observation<number>[]> = { ZQ1: [], ZQ2: [] };
  const transactions: Transaction[] = [];
  const closes: Record<string, Close> = {};
  const rates = { SEK: 0.1 };
  let seed = 42;
  let book = lots(transactions);

  function holdings(day: string) {
    return positions(book, day).map(({ account, symbol, shares, cost }) => {
      const security = securities.find((one) => one.symbol === symbol);
      if (!security) throw new Error('Unknown sample holding');
      const { currency, kind, price } = security;
      const broker = kind === 'fund' ? { brokerValue: price * shares, brokerDay: day } : {};
      return { account, symbol, quantity: shares, cost, currency, kind, ...broker };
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
    }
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
  return { holdings: all, history: { accounts, transactions }, market: { closes, rates } };
}

const data = portfolio();

export function sampleAt(moment: PricesNowResult['state']) {
  const { closes } = data.market;
  const previousDay = Object.values(data.history.accounts)[0]?.at(-1)?.day;
  if (!previousDay) throw new Error('Missing sample evening');
  const day = '2030-01-02';
  const at = `${day}T10:58:00-05:00`;
  const time = { open: '11:00', closed: '17:00', late: '12:00' }[moment];
  const quotes: Record<string, QuoteNow> = {};
  const histories: Record<string, Close[]> = {};
  for (const { symbol, price, currency } of securities) {
    const previous = closes[symbol]?.close ?? price;
    const open = previous * 1.01;
    const last = open * 0.995;
    quotes[symbol] = { day, at, previous, open, last, currency };
    if (moment === 'closed') {
      histories[symbol] = [
        { day: previousDay, close: previous },
        { day, close: last },
      ];
    }
  }
  const prices: PricesNowInput = {
    now: `${day}T${time}:00-05:00`,
    indexQuote: { day, at, last: 100 },
    quotes,
    histories,
  };
  return { ...data, market: { ...data.market, ...prices } };
}

export const sample = sampleAt('open');
