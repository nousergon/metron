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
  const dayChange = 2500 - 2500 / 1.04;
  same(result, {
    holdings: [{ value: 2500, priceFrom: 'broker', dayChange, dayShare: 0.04 }],
    total: { dayChange, dayShare: 0.04 },
  });
});
