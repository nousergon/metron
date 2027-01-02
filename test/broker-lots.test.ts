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
  const lot = { symbol: 'ZQAA', currency: 'USD', quantity: 2, closed: '2030-03-01', cost: 21, proceeds: 60 };
  input.closedLots = sold.map((acquired) => ({ ...lot, key: acquired, acquired }));
  return input;
}

const left = { acquired: '2030-02-01', quantity: 2, cost: 40 };
const ownSale = { acquired: '2030-01-01', closed: '2030-03-01', cost: 20, gain: 40 };
/** Which shares were sold isn't known, but how many and for how much is. */
const noLot = {
  acquired: null,
  closed: '2030-03-01',
  quantity: 2,
  proceeds: 60,
  cost: null,
  gain: null,
  term: 'unknown',
};
const unclear = [{ symbol: 'ZQAA' }];

test('a sale is lost when the broker lists only its open or only its sold lots, or the mixture looks certain', () => {
  // Neither: the transactions explain everything.
  same(fromStatement(bought()), { from: 'transactions', open: [left], closed: [ownSale], incomplete: [] });
  // Only the sold ones: whether the broker kept the same lots isn't known.
  const closed = [{ acquired: '2030-02-01', cost: 21, gain: 39 }];
  same(fromStatement(bought('2030-02-01')), { open: [left], closed, incomplete: unclear });
  // Only the open ones, and then both.
  const open = { complete: true, rows: [{ symbol: 'ZQAA', currency: 'USD', ...left }] };
  same(fromStatement({ ...bought(), openLots: open }), { from: 'broker', closed: [noLot], incomplete: unclear });
  same(fromStatement({ ...bought('2030-02-01'), openLots: open }), { open: [left], closed, incomplete: [] });
});

test('one sale that the broker lists hides another, or the cost of its lot is taken from the transactions', () => {
  const listed = { acquired: '2030-02-01', closed: '2030-03-01', quantity: 2, cost: 21, proceeds: 60 };
  for (const other of [
    { date: '2030-03-01' },
    { date: '2030-04-01' },
    { date: '2030-03-01', currency: 'SEK' },
    { date: '2030-03-01', quantity: 0.000001 },
  ]) {
    const input = bought('2030-02-01');
    input.openLots.complete = true;
    input.transactions.push({
      ...{ key: 't4', kind: 'sell', symbol: 'ZQAA' },
      ...{ account: 'one', currency: 'USD', quantity: 2, price: 40, ...other },
    });
    const { date: closed, currency = 'USD', quantity = 2 } = other;
    const expected = [listed, { ...noLot, closed, currency, quantity, proceeds: quantity * 40 }];
    // Also when the transactions begin after the purchases.
    for (const transactions of [input.transactions, input.transactions.slice(2)]) {
      same(fromStatement({ ...input, transactions }), { open: [], closed: expected, incomplete: unclear });
    }
  }
});

test('more sold than bought matters although the broker lists the sale, or is not noticed when it does not', () => {
  const input = bought('2030-02-01');
  input.openLots.complete = true;
  input.transactions = input.transactions.slice(-1);
  same(fromStatement(input), { closed: [{ cost: 21 }], incomplete: [] });
  for (const complete of [true, false]) {
    same(fromStatement({ ...input, openLots: { complete, rows: [] }, closedLots: [] }), {
      closed: [noLot],
      incomplete: unclear,
    });
  }
  // More moved away than was ever bought: neither a lot nor a sale is left, but the history isn't complete.
  const moved = { account: 'one', symbol: 'ZQAA', currency: 'USD', quantity: 2, key: 't5', date: '2030-03-01' };
  const transactions = [{ ...moved, kind: 'transfer-out' } as const];
  for (const complete of [true, false]) {
    const openLots = { complete, rows: [] };
    same(fromStatement({ ...input, transactions, openLots, closedLots: [] }), {
      ...{ open: [], closed: [], incomplete: complete ? [] : unclear },
    });
  }
});

test('a cost in kronor is taken from dollars', () => {
  const input = bought();
  const [first, , sale] = input.transactions;
  assert.ok(first && sale);
  input.transactions = [{ ...first, currency: 'SEK' }, sale];
  same(fromStatement(input).closed, [{ currency: 'USD', proceeds: 60, cost: null, gain: null }]);
  input.transactions = [{ ...first, currency: 'SEK' }];
  same(fromStatement(input).open, [{ currency: 'SEK', cost: 20 }]);
  // Also where the cost isn't known: the price of the holding is that of another listing.
  const moved = { account: 'one', symbol: 'ZQAA', currency: 'SEK', quantity: 2, key: 't5', date: '2030-01-01' };
  input.transactions = [{ ...moved, kind: 'transfer-in' }];
  const held = { symbol: 'ZQAA', currency: 'USD', quantity: 2, cost: null, value: null };
  input.holdings = { complete: true, rows: [held] };
  same(fromStatement(input).open, [{ currency: 'SEK', cost: null }]);
});
