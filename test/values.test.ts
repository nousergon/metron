import assert from 'node:assert/strict';
import { test } from 'node:test';
import { values } from '../src/core/values.ts';
import { answers, same } from './same.ts';

type AnswerFile = {
  cases: {
    case: string;
    input: Parameters<typeof values>[0];
    expected: unknown;
  }[];
};

const file = answers('values') as AnswerFile;

for (const one of file.cases) {
  test(one.case, () => {
    const before = JSON.stringify(one.input);
    const result = values(one.input);
    same(result, one.expected);
    assert.equal(JSON.stringify(one.input), before);
  });
}

test('a holding without a cost is named and left out of the total gain', () => {
  const result = values({
    holdings: [
      { symbol: 'ZQAA', quantity: 10, cost: null, currency: 'USD' },
      { symbol: 'ZQBB', quantity: 4, cost: 500, currency: 'USD' },
    ],
    closes: {
      ZQAA: { close: 25, day: '2030-06-03' },
      ZQBB: { close: 110, day: '2030-06-03' },
    },
    rates: {},
  });
  same(result, {
    holdings: [
      { symbol: 'ZQAA', value: 250, cost: null, gain: null, gainShare: null },
      { symbol: 'ZQBB', value: 440, cost: 500, gain: -60, gainShare: -0.12 },
    ],
    total: { value: 690, cost: 500, gain: -60, withoutCost: ['ZQAA'] },
  });
});

test('a split does not scale the change of the day by the split factor', () => {
  const result = values({
    holdings: [{ symbol: 'ZQAA', quantity: 10, cost: 2000, currency: 'USD', brokerValue: 2500 }],
    closes: {},
    quotes: { ZQAA: { last: 26, previous: 25, day: '2030-06-04' } },
    rates: {},
  });
  same(result, {
    holdings: [{ value: 2500, priceFrom: 'broker', dayChange: 10, dayShare: 0.04 }],
    total: { dayChange: 10, dayShare: 0.04 },
  });
});

test('the split limits are accepted despite floating-point rounding', () => {
  const result = values({
    holdings: [{ symbol: 'ZQAA', quantity: 3, cost: 1, currency: 'USD', brokerValue: 4.2 }],
    closes: { ZQAA: { close: 0.7, day: '2030-06-03' } },
    rates: {},
  });
  same(result, { holdings: [{ price: 0.7, priceFrom: 'close' }] });
});

test('one cent over twice the value of the broker is not taken for rounding', () => {
  const result = values({
    holdings: [{ symbol: 'ZQAA', quantity: 1, cost: 1, currency: 'USD', brokerValue: 10_000_000 }],
    closes: { ZQAA: { close: 20_000_000.01, day: '2030-06-03' } },
    rates: {},
  });
  same(result, { holdings: [{ price: 10_000_000, priceFrom: 'broker' }] });
});

test('an inherited property is not market data', () => {
  const result = values({
    holdings: [{ symbol: 'constructor', quantity: 5, cost: 50, currency: 'USD' }],
    closes: {},
    rates: {},
  });
  same(result, {
    holdings: [{ price: null, value: null, gain: null }],
    total: { value: 0, cost: 50, gain: 0, withoutPrice: ['constructor'] },
  });
});

test('a price in another currency values a holding', () => {
  const holding = { symbol: 'ZQSE', quantity: 2, cost: 50, currency: 'SEK' };
  const result = values({
    holdings: [holding, { ...holding, brokerValue: 80, brokerDay: '2030-06-02' }, { ...holding, currency: 'USD' }],
    closes: { ZQSE: { close: 30, day: '2030-06-03' } },
    quotes: { ZQSE: { last: 35, previous: 30, day: '2030-06-04' } },
    rates: { SEK: 0.1 },
    currencies: { ZQSE: 'USD' },
  });
  same(result, {
    holdings: [
      { price: null, value: null, dayChange: null },
      { price: 40, value: 8, priceFrom: 'broker', dayChange: null },
      { price: 35, value: 70, dayChange: 10 },
    ],
  });
});

test('a foreign rate of one is not used', () => {
  const result = values({
    holdings: [{ symbol: 'ZQSE', quantity: 100, cost: 3000, currency: 'SEK' }],
    closes: { ZQSE: { close: 36, day: '2030-06-03' } },
    rates: { SEK: 1 },
  });
  same(result, {
    holdings: [{ value: null, cost: null }],
    total: { value: 0, cost: 0, gain: 0, withoutRate: ['ZQSE'] },
  });
});
