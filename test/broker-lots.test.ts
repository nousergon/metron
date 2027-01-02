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
    incomplete: [{ symbol: 'ZQAA' }],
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
  // A part of the open ones: the lot that the transactions would take is still there.
  const part = {
    complete: false,
    rows: [{ symbol: 'ZQAA', currency: 'USD', acquired: '2030-01-01', quantity: 2, cost: 20 }],
  };
  same(fromStatement({ ...bought(), openLots: part }), { closed: [noLot], incomplete: unclear });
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

test('a sale of few shares disappears beside one of many, or the error of adding up is a sale', () => {
  const input = bought();
  input.openLots.complete = true;
  const [, , sale] = input.transactions;
  assert.ok(sale?.kind === 'sell');
  const sell = (...quantities: number[]) => quantities.map((quantity) => ({ ...sale, quantity }));
  const lot = { key: 'l1', symbol: 'ZQAA', currency: 'USD', closed: sale.date, acquired: null, cost: 1, proceeds: 1 };
  for (const [sold, listed, missing] of [
    [[2_000_000, 0.000001], [2_000_000], 0.000001],
    [[0.000000001], [], 0.000000001],
    [[0.3], [0.1, 0.2], null],
    [[0.1, 0.2], [0.3], null],
    [[1_000_000.3], [1_000_000.1, 0.2], null],
    [[2_000_000, 0.000001], Array(2500).fill(800), 0.000001],
    [[32, 0.000000001], [32], 0.000000001],
    [[2_000_000.000000001], [2_000_000], 0.000000001],
    [[2_000_000, 0.000000001], [2_000_000.000000001], null],
    [[0.000000001], [0.0000000005, 0.0000000005], null],
  ] as [number[], number[], number | null][]) {
    const closedLots = listed.map((quantity) => ({ ...lot, quantity }));
    const { closed } = fromStatement({ ...input, transactions: sell(...sold), closedLots });
    const [more] = closed.slice(listed.length);
    assert.equal(more?.quantity ?? null, missing);
  }
  const small = [...sell(2_000_000), ...sell(0.000000001).map((one) => ({ ...one, price: 1 }))];
  const closedLots = [{ ...lot, quantity: 2_000_000, proceeds: 60_000_000 }];
  same(fromStatement({ ...input, transactions: small, closedLots }).closed[1], { proceeds: 0.000000001 });
  // The same where the transactions' own lots lose it.
  const buy = { ...sale, kind: 'buy', date: '2030-01-01' } as const;
  const bits = [32, 0.000000001].map((quantity) => ({ ...buy, quantity }));
  const openLots = { complete: false, rows: [] };
  const all = fromStatement({ ...input, openLots, transactions: [...bits, ...sell(32.000000001)] });
  same(all, { closed: [{ quantity: 32 }, { quantity: 0.000000001, cost: null }], incomplete: unclear });
  // What `lots` takes for nothing is no sale, and its fee isn't taken from another one.
  const nothing = { ...sale, quantity: 1e-10, fees: 1 };
  const { closed } = fromStatement({ ...input, transactions: [...sell(1), nothing] });
  same(closed, [{ quantity: 1, proceeds: 30 }]);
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
  // Nor if the broker has nothing of what the transactions bought.
  const kept = [{ ...moved, kind: 'buy', price: 10 } as const];
  for (const [complete, rows] of [
    [true, transactions],
    [false, transactions],
    [true, kept],
  ] as const) {
    same(fromStatement({ ...input, transactions: rows, openLots: { complete, rows: [] }, closedLots: [] }), {
      ...{ open: [], closed: [], incomplete: unclear },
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
