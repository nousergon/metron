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

/** Bought 2 at 10 and 2 at 20, then sold 2 at 30. `sold` are the broker's lots of that sale, by the day of their purchase. */
function bought(...sold: string[]) {
  const input = emptyStatement();
  const own = { account: 'one', symbol: 'ZQAA', currency: 'USD', quantity: 2 };
  input.openLots.complete = false;
  input.transactions = [
    { ...own, kind: 'buy', key: 't1', date: '2030-01-01', price: 10 },
    { ...own, kind: 'buy', key: 't2', date: '2030-02-01', price: 20 },
    { ...own, kind: 'sell', key: 't3', date: '2030-03-01', price: 30 },
  ];
  input.closedLots = sold.map((acquired) => ({
    symbol: 'ZQAA',
    currency: 'USD',
    quantity: 2,
    key: acquired,
    acquired,
    closed: '2030-03-01',
    cost: 21,
    proceeds: 60,
  }));
  return input;
}

test('a sale is lost, or counts twice, because the broker lists only its open or only its sold lots', () => {
  const second = { acquired: '2030-02-01', quantity: 2, cost: 40 };
  // Only the sold lots: theirs, and what is left by the transactions.
  same(fromStatement(bought('2030-01-01')), {
    open: [second],
    closed: [{ acquired: '2030-01-01', cost: 21, gain: 39 }],
    incomplete: [],
  });
  // Neither, and then only the open lots: the sale of the transactions.
  const sale = [{ acquired: '2030-01-01', closed: '2030-03-01', cost: 20, gain: 40 }];
  same(fromStatement(bought()), { open: [second], closed: sale, incomplete: [] });
  const listed = bought();
  listed.openLots = { complete: true, rows: [{ symbol: 'ZQAA', currency: 'USD', ...second }] };
  same(fromStatement(listed), { from: 'broker', open: [second], closed: sale, incomplete: [] });
});

test('the lots that are left look certain although the broker sold others than the oldest', () => {
  same(fromStatement(bought('2030-02-01')).incomplete, [{ symbol: 'ZQAA' }]);
  // With the broker's own list there is nothing to guess.
  const input = bought('2030-02-01');
  input.openLots.complete = true;
  same(fromStatement(input).incomplete, []);
  // More was sold than was bought, which matters only for a sale that the broker doesn't list.
  const [, , sale] = input.transactions;
  assert.ok(sale);
  input.transactions = [sale];
  same(fromStatement(input).incomplete, []);
  input.closedLots = [];
  same(fromStatement(input), { closed: [], incomplete: [{ symbol: 'ZQAA' }] });
});

test('a cost in kronor is taken from dollars', () => {
  const input = bought();
  const [first, , sale] = input.transactions;
  assert.ok(first && sale);
  input.transactions = [{ ...first, currency: 'SEK' }, sale];
  same(fromStatement(input).closed, [{ currency: 'USD', proceeds: 60, cost: null, gain: null }]);
  input.transactions = [{ ...first, currency: 'SEK' }];
  same(fromStatement(input).open, [{ currency: 'SEK', cost: 20 }]);
});
