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
    incomplete: ['ZQAA'],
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

const sale = {
  key: 'first',
  account: 'one',
  kind: 'sell' as const,
  symbol: 'ZQA',
  currency: 'USD',
  date: '2030-03-01',
  quantity: 3,
  price: 10,
};
const buy = { ...sale, key: 'buy', kind: 'buy' as const, date: '2030-01-01', quantity: 5 };
const open = {
  symbol: sale.symbol,
  currency: sale.currency,
  quantity: sale.quantity,
  acquired: null,
  cost: null,
};
const sold = { ...open, key: 'lot', closed: sale.date, proceeds: null };

for (const symbol of ['ZQA', 'ZQB']) {
  test(`a missing sale of ${symbol} is flagged without adding a lot`, () => {
    const input = emptyStatement();
    const second = { ...sale, key: 'second', symbol, date: '2030-04-01' };
    input.openLots.rows = [open];
    input.transactions = [sale, second];
    input.closedLots = [sold];
    same(fromStatement(input), { from: 'broker', closed: [{ symbol: 'ZQA', quantity: 3 }], incomplete: [symbol] });

    input.closedLots.push({ ...sold, key: 'other', symbol, closed: second.date });
    same(fromStatement(input), { closed: [{ quantity: 3 }, { quantity: 3 }], incomplete: [] });
  });
}

test('a broker sale without a transaction is flagged only above the rounding limit', () => {
  const input = emptyStatement();
  input.closedLots = [sold];
  same(fromStatement(input), { incomplete: ['ZQA'] });
  input.transactions = [{ ...sale, quantity: 3.000001 }];
  same(fromStatement(input), { incomplete: [] });
});

test('partial broker lists flag each symbol once and leave the transaction lots in place', () => {
  const input = emptyStatement();
  input.openLots.complete = false;
  input.transactions = [buy, sale];
  input.closedLots = [sold];
  same(fromStatement(input), {
    from: 'transactions',
    open: [{ quantity: 2 }],
    closed: [{ quantity: 3, cost: 30 }],
    incomplete: ['ZQA'],
  });
  input.openLots.rows = [{ ...open, symbol: 'ZQB' }, open];
  same(fromStatement(input), { incomplete: ['ZQA', 'ZQB'] });
});

test('selling more than was bought is flagged even without broker lots', () => {
  const input = emptyStatement();
  input.openLots.complete = false;
  input.transactions = [{ ...buy, quantity: 2 }, sale];
  same(fromStatement(input), { incomplete: ['ZQA'] });
});

test('a broker sale in one currency hides the missing sale in another', () => {
  const input = emptyStatement();
  input.transactions = [{ ...sale, currency: 'SEK' }];
  input.closedLots = [sold];
  same(fromStatement(input), { incomplete: ['ZQA'] });
});

test('shares that the broker lists nowhere are gone without a word', () => {
  const input = emptyStatement();
  input.transactions = [buy];
  same(fromStatement(input), { open: [], closed: [], incomplete: ['ZQA'] });
  const { price: _, ...moved } = { ...sale, kind: 'transfer-out' as const };
  input.transactions = [moved];
  same(fromStatement(input), { incomplete: ['ZQA'] });
  input.transactions = [buy, { ...moved, quantity: 5 }];
  same(fromStatement(input), { incomplete: [] });
});

test('a trace left by rounding stands there as a lot', () => {
  const input = emptyStatement();
  input.openLots.rows = [0.1, 0.1, 0.5].map((quantity, i) => ({ ...open, quantity, acquired: `2030-01-0${i + 1}` }));
  input.holdings = { complete: true, rows: [{ ...open, quantity: 0.5, value: null }] };
  assert.deepEqual(
    fromStatement(input).open.map((one) => one.acquired),
    ['2030-01-03'],
  );
});
