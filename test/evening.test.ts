import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountReturn, type Observation } from '../src/core/account-return.ts';
import { evening } from '../src/core/evening.ts';
import { readTransactions } from '../src/core/transactions.ts';
import { same } from './same.ts';

const sunday = '2030-01-06';
const monday = '2030-01-07';
const tuesday = '2030-01-08';

test('a purchase reported the next morning counts with its shares and its money on the same evening', () => {
  const purchase = {
    key: 'buy-1',
    date: monday,
    account: 'one',
    currency: 'USD',
    kind: 'buy',
    symbol: 'ZQAA',
    quantity: 10,
    price: 10,
  } as const;
  const closes = {
    monday: { ZQAA: { close: 10, day: monday } },
    tuesday: { ZQAA: { close: 12, day: tuesday } },
  };

  const before = evening({
    day: sunday,
    holdings: [],
    cash: 100,
    transactions: [],
    closes: {},
    rates: {},
  });
  const reported = evening({
    day: monday,
    holdings: [],
    cash: 100,
    transactions: [],
    closes: closes.monday,
    rates: {},
  });
  const after = evening({
    day: tuesday,
    holdings: [{ symbol: 'ZQAA', quantity: 10, cost: 100, currency: 'USD' }],
    cash: 0,
    transactions: [{ ...purchase, countedOn: null }],
    closes: closes.tuesday,
    rates: {},
  });

  same(reported, { value: 0, cost: 0, cash: 100, shares: {}, withoutPrice: [], counted: [] });
  same(after, {
    value: 120,
    cost: 100,
    cash: 0,
    shares: { ZQAA: 10 },
    withoutPrice: [],
    counted: ['buy-1'],
  });

  const observations: Observation[] = [
    { day: sunday, holdings: before.value ?? 0, cash: before.cash, shares: before.shares },
    { day: monday, holdings: reported.value ?? 0, cash: reported.cash, shares: reported.shares },
    { day: tuesday, holdings: after.value ?? 0, cash: after.cash, shares: after.shares },
  ];
  const countedDays = readTransactions([{ ...purchase, date: tuesday }]);
  const datedDays = readTransactions([purchase]);

  const counted = accountReturn({ observations, transactions: countedDays });
  same(counted, {
    reason: null,
    afterCosts: 0.2,
    days: [
      { to: monday, return: 0, addsUp: true },
      { to: tuesday, return: 0.2, addsUp: true },
    ],
  });

  const dated = accountReturn({ observations, transactions: datedDays });
  assert.ok(dated.reason);
  assert.equal(dated.days[0]?.addsUp, false);
  assert.equal(dated.days[1]?.addsUp, false);
});

test('a holding in SEK is valued and costed in dollars at the rate of the day', () => {
  const result = evening({
    day: monday,
    holdings: [{ symbol: 'ZQSE', quantity: 10, cost: 500, currency: 'SEK' }],
    cash: 0,
    transactions: [],
    closes: { ZQSE: { close: 100, day: monday } },
    rates: { SEK: 0.1 },
  });
  same(result, {
    value: 100,
    cost: 50,
    cash: 0,
    shares: { ZQSE: 10 },
    withoutPrice: [],
    counted: [],
  });
});

test('a holding without a price is named and left out of the value', () => {
  const result = evening({
    day: monday,
    holdings: [
      { symbol: 'ZQAA', quantity: 10, cost: 200, currency: 'USD' },
      { symbol: 'ZQBB', quantity: 4, cost: 400, currency: 'USD' },
    ],
    cash: 0,
    transactions: [],
    closes: { ZQAA: { close: 25, day: monday } },
    rates: {},
  });
  same(result, {
    value: 250,
    cost: 600,
    shares: { ZQAA: 10, ZQBB: 4 },
    withoutPrice: ['ZQBB'],
  });
});

test('only a broker value from the same evening can replace a close or supply a missing price', () => {
  const holdings = [
    { symbol: 'ZQAA', quantity: 2, currency: 'USD', brokerValue: 100, brokerDay: tuesday },
    { symbol: 'ZQBB', quantity: 1, currency: 'USD', brokerValue: 30, brokerDay: tuesday },
    { symbol: 'ZQCC', quantity: 1, currency: 'USD', brokerValue: 40, brokerDay: monday },
  ];
  const before = structuredClone(holdings);
  const result = evening({
    day: monday,
    holdings,
    transactions: [],
    closes: { ZQAA: { close: 10, day: monday } },
  });
  same(result, { value: 60, withoutPrice: ['ZQBB'] });
  assert.deepEqual(holdings, before);
});

test('unknown cash stays unknown and a cash currency without a rate makes the cash unknown', () => {
  const unknown = evening({
    day: monday,
    holdings: [],
    cash: null,
    transactions: [],
    closes: {},
    rates: {},
  });
  same(unknown, { value: 0, cost: 0, cash: null });

  const missingRate = evening({
    day: monday,
    holdings: [],
    cash: { USD: 10, ZQXX: 5 },
    transactions: [],
    closes: {},
    rates: {},
  });
  same(missingRate, { value: 0, cost: 0, cash: null });
});

test('an account that holds nothing has a value and cash of zero', () => {
  const result = evening({
    day: monday,
    holdings: [],
    cash: {},
    transactions: [],
    closes: {},
    rates: {},
  });
  same(result, {
    value: 0,
    cost: 0,
    cash: 0,
    shares: {},
    withoutPrice: [],
    counted: [],
  });
});

test('a holding named __proto__ keeps its same-day close', () => {
  const symbol = '__proto__';
  const result = evening({
    day: monday,
    holdings: [{ symbol, quantity: 10, cost: 100, currency: 'USD' }],
    cash: 0,
    transactions: [],
    closes: { [symbol]: { close: 26, day: monday } },
    rates: {},
  });
  same(result, { value: 260, cost: 100, withoutPrice: [] });
});

test('a holding without a rate does not discard the value of the others', () => {
  const result = evening({
    day: monday,
    holdings: [
      { symbol: 'ZQSE', quantity: 100, cost: 3000, currency: 'SEK' },
      { symbol: 'ZQAA', quantity: 10, cost: 200, currency: 'USD' },
      { symbol: 'ZQXX', quantity: 5, cost: 50, currency: 'SEK' },
    ],
    cash: 0,
    transactions: [],
    closes: {
      ZQSE: { close: 36, day: monday },
      ZQAA: { close: 25, day: monday },
    },
    rates: { SEK: null },
  });
  same(result, { value: 250, cost: null, withoutPrice: ['ZQXX'] });
});

test('a holding without a known cost makes the cost unknown', () => {
  const result = evening({
    day: monday,
    holdings: [
      { symbol: 'ZQAA', quantity: 10, cost: 200, currency: 'USD' },
      { symbol: 'ZQBB', quantity: 4, cost: null, currency: 'USD' },
    ],
    cash: 0,
    transactions: [],
    closes: {
      ZQAA: { close: 25, day: monday },
      ZQBB: { close: 50, day: monday },
    },
    rates: {},
  });
  same(result, { value: 450, cost: null });
});

test('a transaction dated after the day waits, and one already counted is not counted again', () => {
  const result = evening({
    day: monday,
    holdings: [],
    cash: 0,
    transactions: [
      { key: 'later', date: tuesday, countedOn: null },
      { key: 'already', date: monday, countedOn: monday },
      { key: 'now', date: monday, countedOn: null },
    ],
    closes: {},
    rates: {},
  });
  assert.deepEqual(result.counted, ['now']);
});

test('nothing is rounded and the input is never changed', () => {
  const input = {
    day: monday,
    holdings: [{ symbol: 'ZQAA', quantity: 3, cost: 10.123456789, currency: 'USD' }],
    cash: { USD: 0.1, SEK: 2.5 },
    transactions: [{ key: 'now', date: monday, countedOn: null }],
    closes: { ZQAA: { close: 3.333333333, day: monday } },
    rates: { SEK: 0.123456789 },
  };
  const before = structuredClone(input);
  const result = evening(input);
  same(result, {
    value: 3 * 3.333333333,
    cost: 10.123456789,
    cash: 0.1 + 2.5 * 0.123456789,
    counted: ['now'],
  });
  assert.deepEqual(input, before);
});
