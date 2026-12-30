import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromStatement } from '../src/core/broker-lots.ts';
import { readLine, type Statement } from '../src/data/statement.ts';
import { income } from '../src/tax/income.ts';
import { answers, same } from './same.ts';

type Case = { case: string; input: { account: string; taxType: string }; expected: unknown };
const file = answers('broker-lots') as { cases: Case[] };

function statement(input: Case['input']): Statement {
  const { account: id, taxType } = input;
  const result = readLine({
    ...input,
    type: 'statement',
    source: 'test',
    account: { id, name: id, portfolio: 'test', taxType },
  });
  assert.equal(result.type, 'statement');
  return result;
}

for (const one of file.cases) {
  test(one.case, () => {
    const input = statement(one.input);
    const before = structuredClone(input);
    const result = fromStatement(input);
    assert.deepEqual(input, before);
    same(result, one.expected);
  });
}

test('income uses the cost of the lot the broker sold', () => {
  const one = file.cases.find((one) => one.case === 'newest-sold-first');
  assert.ok(one);
  const { closed } = fromStatement(statement(one.input));
  const result = income({ transactions: [], closed, ratesByDay: {}, taxDeferredAccounts: [] });
  same(result, { years: [{ year: 2030, shortTerm: 40, total: 40 }], leftOut: 0 });
});

function emptyStatement(): Statement {
  return {
    type: 'statement',
    source: 'test',
    day: '2030-06-03',
    account: { id: 'one', name: 'one', portfolio: 'test', taxType: 'taxable' },
    holdings: { complete: false, rows: [] },
    cash: null,
    transactions: [],
    openLots: { complete: true, rows: [] },
    closedLots: [],
  };
}

test('missing shares close the oldest lot and only the missing part of the next', () => {
  const input = emptyStatement();
  const shares = { symbol: 'ZQAA', currency: 'USD', quantity: 4 };
  input.openLots.rows = [
    { ...shares, acquired: '2030-02-01', cost: 40 },
    { ...shares, acquired: '2030-01-01', cost: 20 },
  ];
  input.holdings = { complete: true, rows: [{ ...shares, quantity: 3, cost: null, value: null }] };
  const before = structuredClone(input);
  same(fromStatement(input), {
    open: [{ quantity: 3, cost: 30 }],
    closed: [
      { quantity: 4, cost: 20 },
      { quantity: 1, cost: 10 },
    ],
    unexplained: [{ symbol: 'ZQAA', quantity: -5 }],
  });
  assert.deepEqual(input, before);
});

test('a complete empty list counts and a millionth of a share needs no explanation', () => {
  const input = emptyStatement();
  input.holdings = {
    complete: true,
    rows: [{ symbol: 'ZQAA', currency: 'USD', quantity: 0.000001, cost: null, value: null }],
  };
  same(fromStatement(input), { from: 'broker', open: [], closed: [], unexplained: [] });
});
