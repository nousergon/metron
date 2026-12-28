import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromStatement } from '../src/core/broker-lots.ts';
import { readTransactions } from '../src/core/transactions.ts';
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
    assert.deepEqual(readTransactions(result.trades), result.trades);
    same(result, one.expected);
  });
}

test('income uses the cost of the lot the broker sold', () => {
  const one = file.cases.find((one) => one.case === 'newest-sold-first');
  assert.ok(one);
  const { trades, closed } = fromStatement(statement(one.input));
  const result = income({ transactions: trades, closed, ratesByDay: {}, taxDeferredAccounts: [] });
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

test('same-day sales use total proceeds and follow purchases and arrivals', () => {
  const input = emptyStatement();
  const lot = { symbol: 'ZQBB', acquired: input.day, quantity: 1, currency: 'USD' };
  input.closedLots = [
    { ...lot, key: 'a', closed: input.day, cost: 1.001, proceeds: 2.001 },
    { ...lot, key: 'b', closed: input.day, cost: 1.002, proceeds: 3.002 },
  ];
  input.openLots.rows = [
    { ...lot, cost: null },
    { ...lot, symbol: 'ZQAA', cost: 3 },
    { ...lot, acquired: null, cost: 4 },
    { ...lot, quantity: 0, cost: 5 },
  ];
  const result = fromStatement(input);
  same(result.trades, [
    { kind: 'buy', symbol: 'ZQAA', amount: 3 },
    { kind: 'buy', symbol: 'ZQBB', quantity: 2, amount: 2.003 },
    { kind: 'transfer-in', symbol: 'ZQBB', quantity: 1 },
    { kind: 'sell', symbol: 'ZQBB', quantity: 2, amount: 5.003, price: 2.5015 },
  ]);
  assert.equal(result.open.length, 3);
  assert.deepEqual(result.unexplained, []);
});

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
    trades: [
      { quantity: 4, amount: 20 },
      { quantity: 4, amount: 40 },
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
  same(fromStatement(input), { from: 'broker', open: [], closed: [], trades: [], unexplained: [] });
});
