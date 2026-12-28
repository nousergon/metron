import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ifSold, openLots, type SaleInput } from '../src/tax/sale.ts';
import { answers, same } from './same.ts';

type Case = {
  case: string;
  input: unknown;
  expected: unknown;
};

const data = answers('tax') as { cases: Case[] };

for (const one of data.cases) {
  test(`tax: ${one.case}`, () => {
    const result = one.case === 'open-lots' ? openLots(one.input as never) : ifSold(one.input as never);
    same(result, one.expected);
  });
}

const input: SaleInput = {
  lots: [
    { acquired: null, quantity: 10, costPerShare: 5 },
    { acquired: '2029-01-08', quantity: 10, costPerShare: 8 },
    { acquired: '2030-02-04', quantity: 10, costPerShare: null },
  ],
  quantity: 5,
  price: 10,
  day: '2030-12-02',
  rates: { short: 0.2, long: 0.1, state: 0 },
  picks: null,
};

test('a sale that should be refused is calculated', () => {
  const wrong: Partial<SaleInput>[] = [
    { quantity: 0 },
    { quantity: -1 },
    { quantity: 31 },
    { picks: [{ lot: 3, quantity: 5 }] },
    {
      picks: [
        { lot: 0, quantity: 2 },
        { lot: 0, quantity: 3 },
      ],
    },
    { quantity: 11, picks: [{ lot: 0, quantity: 11 }] },
    { picks: [{ lot: 0, quantity: 4 }] },
    { rates: { short: -0.1, long: 0.1, state: 0 } },
    { rates: { short: 0.2, long: 0.1, state: 1.1 } },
  ];
  for (const change of wrong) {
    const result = ifSold({ ...input, ...change });
    assert.ok('refused' in result && result.reason, JSON.stringify(change));
  }
});

test('a lot with an unknown cost is counted as if it had one', () => {
  const open = openLots(input);
  same(open, { shortTerm: null, longTerm: 20, losses: null });
  assert.equal(open.lots[2]?.gain, null);
  const result = ifSold({ ...input, picks: [{ lot: 2, quantity: 5 }] });
  assert.ok('refused' in result && /cost.*missing/.test(result.reason));
});

test('a lot with an unknown day is sold before older ones or taxed as long-term', () => {
  same(ifSold(input), { taxShort: 0, taxLong: 1, lots: [{ lot: 1 }] });
  same(ifSold({ ...input, picks: [{ lot: 0, quantity: 5 }] }), { taxShort: 5, taxLong: 0 });
});

test('the input is changed', () => {
  const before = structuredClone(input);
  openLots(input);
  ifSold({ ...input, quantity: 15 });
  assert.deepEqual(input, before);
});
