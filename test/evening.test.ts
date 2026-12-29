import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountReturn } from '../src/core/account-return.ts';
import { evening } from '../src/core/evening.ts';
import type { Transaction } from '../src/core/transactions.ts';
import { same } from './same.ts';

const friday = '2030-01-04';
const monday = '2030-01-07';
const tuesday = '2030-01-08';
const empty = { day: monday, holdings: [], cash: [], transactions: [], closes: {}, rates: {} } as const;

test('a late purchase counts with its shares and cash, not on the trade date', () => {
  const purchase = {
    key: 'buy',
    date: monday,
    countedOn: null,
    account: 'one',
    currency: 'USD',
    kind: 'buy',
    symbol: 'ZQBB',
    quantity: 5,
    price: 10,
  } satisfies Transaction & { key: string; countedOn: null };
  const snapshots = [
    { day: friday, price: 9, cash: 100, transactions: [] },
    { day: monday, price: 10, cash: 100, transactions: [] },
    { day: tuesday, price: 12, cash: 50, transactions: [purchase] },
  ].map(({ day, price, cash, transactions }) => {
    const holdings = [{ symbol: 'ZQAA', quantity: 10, cost: 90, currency: 'USD' }];
    if (transactions.length) holdings.push({ symbol: 'ZQBB', quantity: 5, cost: 50, currency: 'USD' });
    return {
      day,
      ...evening({
        day,
        holdings,
        cash,
        transactions,
        closes: { ZQAA: { close: price, day }, ZQBB: { close: purchase.price, day } },
        rates: {},
      }),
    };
  });
  assert.deepEqual(
    snapshots.slice(1).map(({ cash, shares, counted }) => ({ cash, shares, counted })),
    [
      { cash: 100, shares: { ZQAA: 10 }, counted: [] },
      { cash: 50, shares: { ZQAA: 10, ZQBB: 5 }, counted: [purchase.key] },
    ],
  );

  const observations = snapshots.map(({ day, value, cash, shares }) => {
    assert.ok(value !== null);
    return { day, holdings: value, cash, shares };
  });
  const transactions = snapshots.flatMap(({ day, counted }) =>
    counted.includes(purchase.key) ? [{ ...purchase, date: day }] : [],
  );
  same(accountReturn({ observations, transactions }), {
    reason: null,
    afterCosts: 220 / 190 - 1,
    days: [
      { to: monday, price: 10, return: 200 / 190 - 1, addsUp: true },
      { to: tuesday, price: 20, return: 220 / 200 - 1, addsUp: true },
    ],
  });
  same(accountReturn({ observations, transactions: [purchase] }), {
    afterCosts: null,
    days: [
      { to: monday, return: null, addsUp: false },
      { to: tuesday, return: null, addsUp: false },
    ],
  });
});

test('SEK holdings and cash use the evening rate without rounding or changing the input', () => {
  const input = {
    ...empty,
    holdings: [{ symbol: 'ZQSE', quantity: 3.125, cost: 100.123456789, currency: 'SEK' }],
    closes: { ZQSE: { close: 35.123456789, day: monday } },
    cash: [
      { currency: 'USD', amount: 10 },
      { currency: 'SEK', amount: -2.5 },
    ],
    rates: { SEK: 0.0987654321 },
    transactions: [{ key: 'buy', date: monday, countedOn: null }],
  };
  const before = structuredClone(input);
  const [holding] = input.holdings;
  assert.ok(holding);
  assert.deepEqual(evening(input), {
    value: holding.quantity * input.closes.ZQSE.close * input.rates.SEK,
    cost: holding.cost * input.rates.SEK,
    cash: 10 - 2.5 * input.rates.SEK,
    shares: { ZQSE: holding.quantity },
    withoutPrice: [],
    counted: ['buy'],
  });
  assert.deepEqual(input, before);
});

test('neither a close nor a broker value from another day prices a holding', () => {
  const symbol = '__proto__';
  const result = evening({
    ...empty,
    holdings: [
      { symbol, quantity: 10, cost: 200, currency: 'USD', brokerValue: 2000, brokerDay: tuesday },
      { symbol: 'ZQBB', quantity: 4, cost: 100, currency: 'USD', brokerValue: 120, brokerDay: tuesday },
      { symbol: 'ZQCC', quantity: 1, cost: 30, currency: 'USD', brokerValue: 40, brokerDay: monday },
    ],
    closes: { [symbol]: { close: 26, day: monday }, ZQBB: { close: 25, day: friday } },
  });
  assert.deepEqual(result, {
    value: 300,
    cost: 330,
    cash: 0,
    shares: { [symbol]: 10, ZQBB: 4, ZQCC: 1 },
    withoutPrice: ['ZQBB'],
    counted: [],
  });
});

test('missing FX makes priced value unknown but does not discard other value for an unpriced holding', () => {
  const input = {
    ...empty,
    holdings: [
      { symbol: 'ZQAA', quantity: 10, cost: 200, currency: 'USD' },
      { symbol: 'ZQSE', quantity: 100, cost: 3000, currency: 'SEK' },
    ],
    closes: { ZQAA: { close: 25, day: monday } },
  };
  same(evening(input), { value: 250, cost: null, withoutPrice: ['ZQSE'] });
  same(evening({ ...input, closes: { ...input.closes, ZQSE: { close: 36, day: monday } } }), {
    value: null,
    cost: null,
    withoutPrice: ['ZQSE'],
  });
});

test('missing cost does not leave a partial cost total', () => {
  const result = evening({
    ...empty,
    holdings: [
      { symbol: 'ZQAA', quantity: 10, cost: 200, currency: 'USD' },
      { symbol: 'ZQBB', quantity: 4, cost: null, currency: 'USD' },
    ],
    closes: { ZQAA: { close: 25, day: monday }, ZQBB: { close: 50, day: monday } },
  });
  same(result, { value: 450, cost: null, withoutPrice: [] });
});

test('missing cash or FX never looks like a known cash balance', () => {
  const { cash, ...withoutCash } = empty;
  assert.equal(evening(withoutCash).cash, null);
  assert.equal(evening({ ...empty, cash: null }).cash, null);
  const cashBalances = { USD: 10, SEK: 5 };
  for (const rate of [undefined, null, 1, 0, -0.1, Infinity, NaN]) {
    assert.equal(evening({ ...empty, cash: cashBalances, rates: { SEK: rate } }).cash, null);
  }
});

test('an explicitly empty account does not have unknown value or cash', () => {
  assert.deepEqual(evening(empty), { value: 0, cost: 0, cash: 0, shares: {}, withoutPrice: [], counted: [] });
});

test('future transactions wait and previously counted transactions do not count again', () => {
  const transactions = [
    { key: 'future', date: tuesday, countedOn: null },
    { key: 'already', date: friday, countedOn: monday },
    { key: 'today', date: monday },
  ];
  assert.deepEqual(evening({ ...empty, transactions }).counted, ['today']);
});
