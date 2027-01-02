import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evening } from '../src/core/evening.ts';
import { same } from './same.ts';

const friday = '2030-01-04';
const monday = '2030-01-07';
const tuesday = '2030-01-08';
const empty = { day: monday, holdings: [], cash: [], closes: {}, rates: {} } as const;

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
  };
  const before = structuredClone(input);
  const [holding] = input.holdings;
  assert.ok(holding);
  assert.deepEqual(evening(input), {
    value: holding.quantity * input.closes.ZQSE.close * input.rates.SEK,
    cost: holding.cost * input.rates.SEK,
    cash: 10 - 2.5 * input.rates.SEK,
    balances: { USD: 10, SEK: -2.5 },
    shares: { ZQSE: holding.quantity },
    withoutPrice: [],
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
    balances: {},
    shares: { [symbol]: 10, ZQBB: 4, ZQCC: 1 },
    withoutPrice: ['ZQBB'],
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
  assert.deepEqual(evening(empty), { value: 0, cost: 0, cash: 0, balances: {}, shares: {}, withoutPrice: [] });
});
