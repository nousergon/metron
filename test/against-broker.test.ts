import assert from 'node:assert/strict';
import { test } from 'node:test';
import { againstBroker } from '../src/core/against-broker.ts';
import type { Statement } from '../src/data/statement.ts';

const day = '2028-05-02';
const at = { account: 'ZQ1', currency: 'USD', symbol: 'ZQA' };
const held = { symbol: 'ZQA', quantity: 3, cost: 30, currency: 'USD', value: 60.5 };
const close = { day, close: 20, currency: 'USD' };
const transactions: Statement['transactions'] = [
  { ...at, key: 'ZQT1', date: '2028-04-03', kind: 'buy', quantity: 5, price: 10 },
  { ...at, key: 'ZQT2', date: '2028-04-04', kind: 'sell', quantity: 2, price: 11 },
];

function results(
  rows: (typeof held | (Omit<typeof held, 'value'> & { value: null }))[],
  {
    closes = { ZQA: close },
    trades = transactions,
    complete = true,
  }: Partial<{
    closes: Record<string, typeof close>;
    trades: Statement['transactions'];
    complete: boolean;
  }> = {},
) {
  const statement: Statement = {
    type: 'statement',
    source: 'file',
    day,
    account: { id: 'ZQ1', portfolio: 'ZQMAIN', name: 'ZQ One', taxType: null },
    holdings: { complete, rows },
    cash: null,
    transactions: trades,
    openLots: { complete: false, rows: [] },
    closedLots: [],
  };
  return againstBroker(statement, closes).map(({ symbol, kind, ours, broker, result }) =>
    [symbol, kind, ours, broker, result].join(' '),
  );
}

test('other shares or another value than the broker has are the same, or what is unknown is', () => {
  assert.deepEqual(results([held]), ['ZQA shares 3 3 same', 'ZQA value 60 60.5 same']);
  assert.deepEqual(results([{ ...held, quantity: 4, value: 70 }]), [
    'ZQA shares 3 4 different',
    'ZQA value 80 70 different',
  ]);
  assert.equal(results([{ ...held, value: 70 }])[1], 'ZQA value 60 70 different');
  // Exactly the limit, which is a little more once it is multiplied.
  assert.equal(
    results([{ ...held, value: 50 }], { closes: { ZQA: { ...close, close: 50.5 / 3 } } })[1]?.slice(-4),
    'same',
  );

  for (const other of [
    { ...close, day: '2028-05-01' },
    { ...close, currency: 'SEK' },
    { ...close, close: 0 },
  ]) {
    assert.equal(results([held], { closes: { ZQA: other } })[1], 'ZQA value  60.5 unknown');
  }
  assert.equal(results([held], { closes: {} })[1], 'ZQA value  60.5 unknown');
  assert.equal(results([{ ...held, value: null }])[1], 'ZQA value 60  unknown');

  assert.equal(results([held], { trades: [] })[0], 'ZQA shares  3 unknown');
  assert.equal(results([held], { trades: transactions.slice(1) })[0], 'ZQA shares  3 unknown');
  assert.deepEqual(results([held], { complete: false }), []);
});

test('shares that only the transactions have are not seen, or those that were sold are', () => {
  assert.deepEqual(results([]), ['ZQA shares 3 0 different', 'ZQA value   unknown']);
  const little = { ...at, key: 'ZQT1', date: '2028-04-03', kind: 'buy' as const, quantity: 1e-7, price: 10 };
  assert.equal(results([], { trades: [little] })[0], 'ZQA shares 1e-7 0 different');
  const sold = { ...at, key: 'ZQT3', date: '2028-04-05', kind: 'sell' as const, quantity: 3, price: 11 };
  assert.deepEqual(results([], { trades: [...transactions, sold] }), []);
  assert.equal(results([held], { trades: [...transactions, sold] })[0], 'ZQA shares 0 3 different');
});
