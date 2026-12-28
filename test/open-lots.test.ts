import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type OpenInDollarsInput, openInDollars } from '../src/tax/open-lots.ts';
import { answers, same } from './same.ts';

type Case = {
  case: string;
  input: OpenInDollarsInput;
  expected: unknown;
};

const file = answers('tax-lots') as { cases: Case[] };

for (const one of file.cases) {
  test(one.case, () => {
    const before = JSON.stringify(one.input);
    const result = openInDollars(one.input);
    assert.equal(JSON.stringify(one.input), before);
    same(result, one.expected);
  });
}

test('no lots gives an empty list and sums of zero', () => {
  same(
    openInDollars({
      lots: [],
      taxableAccounts: [],
      prices: {},
      ratesByDay: {},
      day: '2030-12-02',
      withoutHistory: [],
    }),
    {
      lots: [],
      shortTerm: 0,
      longTerm: 0,
      losses: 0,
      withoutCost: 0,
      withoutPrice: 0,
      withoutRate: 0,
      byLot: 0,
      notByLot: [],
      total: 0,
      accountsLeftOut: 0,
    },
  );
});

test('a lot at its cost has a gain and a loss of zero and no reason to count', () => {
  same(
    openInDollars({
      lots: [
        {
          account: 'one',
          symbol: 'ZQAA',
          acquired: '2030-02-04',
          quantity: 10,
          costPerShare: 20,
          currency: 'USD',
        },
      ],
      taxableAccounts: ['one'],
      prices: { ZQAA: 20 },
      ratesByDay: {},
      day: '2030-12-02',
      withoutHistory: [],
    }),
    {
      lots: [
        {
          account: 'one',
          symbol: 'ZQAA',
          acquired: '2030-02-04',
          quantity: 10,
          term: 'short',
          cost: 200,
          value: 200,
          gain: 0,
          loss: 0,
        },
      ],
      shortTerm: 0,
      longTerm: 0,
      losses: 0,
      withoutCost: 0,
      withoutPrice: 0,
      withoutRate: 0,
      byLot: 0,
      notByLot: [],
      total: 0,
      accountsLeftOut: 0,
    },
  );
});

test('a gain smaller than a cent is not rounded', () => {
  const result = openInDollars({
    lots: [
      {
        account: 'one',
        symbol: 'ZQAA',
        acquired: '2030-02-04',
        quantity: 1,
        costPerShare: 10.001,
        currency: 'USD',
      },
    ],
    taxableAccounts: ['one'],
    prices: { ZQAA: 10.004 },
    ratesByDay: {},
    day: '2030-12-02',
    withoutHistory: [],
  });
  same(result.lots[0], { gain: 0.003, loss: 0 });
});

test('a lot with an unknown day and a gain counts as short-term', () => {
  const result = openInDollars({
    lots: [
      {
        account: 'one',
        symbol: 'ZQAA',
        acquired: null,
        quantity: 10,
        costPerShare: 20,
        currency: 'USD',
      },
    ],
    taxableAccounts: ['one'],
    prices: { ZQAA: 30 },
    ratesByDay: {},
    day: '2030-12-02',
    withoutHistory: [],
  });
  same(result.lots[0], { term: 'unknown', cost: 200, value: 300, gain: 100, loss: 0 });
  same(result, { shortTerm: 100, longTerm: 0, byLot: 100, total: 100 });
});

test('an inherited property does not supply a lot price', () => {
  const result = openInDollars({
    lots: [
      { account: 'one', symbol: 'constructor', acquired: '2030-02-04', quantity: 5, costPerShare: 10, currency: 'USD' },
    ],
    taxableAccounts: ['one'],
    prices: {},
    ratesByDay: {},
    day: '2030-12-02',
    withoutHistory: [],
  });
  same(result, {
    lots: [{ cost: 50, value: null, gain: null, loss: null }],
    withoutPrice: 1,
    shortTerm: 0,
    losses: 0,
    total: 0,
  });
});
