import assert from 'node:assert/strict';
import { test } from 'node:test';
import { againstBroker, totalAgainstBroker } from '../src/core/against-broker.ts';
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
  rows: Statement['holdings']['rows'],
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
  assert.deepEqual(results([held]), ['ZQA shares 3 3 same', 'ZQA value 60 60.5 same', 'ZQA cost 30 30 same']);
  assert.deepEqual(results([{ ...held, quantity: 4, value: 70 }]), [
    'ZQA shares 3 4 different',
    'ZQA value 80 70 different',
    'ZQA cost  30 unknown',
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
  assert.deepEqual(results([]), ['ZQA shares 3 0 different', 'ZQA value   unknown', 'ZQA cost   unknown']);
  const little = { ...at, key: 'ZQT1', date: '2028-04-03', kind: 'buy' as const, quantity: 1e-7, price: 10 };
  assert.equal(results([], { trades: [little] })[0], 'ZQA shares 1e-7 0 different');
  const sold = { ...at, key: 'ZQT3', date: '2028-04-05', kind: 'sell' as const, quantity: 3, price: 11 };
  assert.deepEqual(results([], { trades: [...transactions, sold] }), []);
  assert.equal(results([held], { trades: [...transactions, sold] })[0], 'ZQA shares 0 3 different');
});

test('rounding at the cost limit differs, or a larger difference passes', () => {
  const buy = { ...at, key: 'ZQT1', date: '2028-04-03', kind: 'buy' as const, quantity: 3, price: 20 };
  assert.equal(results([{ ...held, cost: 61 }], { trades: [buy] })[2], 'ZQA cost 60 61 same');
  assert.equal(results([{ ...held, cost: 62 }], { trades: [buy] })[2], 'ZQA cost 60 62 different');
  for (const [cost, limit] of [
    [9000, 9],
    [500, 1],
  ] as const) {
    const one = { ...held, quantity: 1, cost };
    const trade = { ...buy, quantity: 1, price: cost - limit };
    assert.equal(results([one], { trades: [trade] })[2], `ZQA cost ${cost - limit} ${cost} same`);
    trade.price--;
    assert.equal(results([one], { trades: [trade] })[2], `ZQA cost ${trade.price} ${cost} different`);
  }
});

test('a partial cost or costs in different currencies are compared, or zero is lost', () => {
  const buy = { ...at, key: 'ZQT1', date: '2028-04-03', kind: 'buy' as const, quantity: 2, price: 10 };
  const transfer = { ...at, key: 'ZQT2', date: '2028-04-04', kind: 'transfer-in' as const, quantity: 1 };
  const known = { ...transfer, costPerShare: 10 };
  const trades = [buy, known];
  const two = { ...held, quantity: 2, cost: 20 };
  const one = { ...held, quantity: 1, cost: 10 };
  assert.equal(results([two, one], { trades, closes: {} })[2], 'ZQA cost 30 30 same');
  assert.equal(results([two, { ...one, cost: null }], { trades })[2], 'ZQA cost 30  unknown');
  assert.equal(results([two, { ...one, currency: 'SEK' }], { trades })[2], 'ZQA cost 30  unknown');
  for (const partial of [[], [buy], [buy, transfer], [{ ...buy, currency: 'SEK' }, known]]) {
    assert.equal(results([held], { trades: partial })[2], 'ZQA cost  30 unknown');
  }
  assert.equal(results([{ ...one, cost: 0 }], { trades: [{ ...transfer, costPerShare: 0 }] })[2], 'ZQA cost 0 0 same');
});

test('missing cash is not noticed, or a total that nobody knows is a difference', () => {
  const statement: Statement = {
    type: 'statement',
    source: 'file',
    day,
    account: { id: 'ZQ1', portfolio: 'ZQMAIN', name: 'ZQ One', taxType: null },
    holdings: { complete: true, rows: [{ ...held, value: 50 }] },
    cash: [
      { currency: 'USD', amount: 10 },
      { currency: 'SEK', amount: 100 },
    ],
    total: { currency: 'USD', amount: 70 },
    transactions: [],
    openLots: { complete: false, rows: [] },
    closedLots: [],
  };
  const rates = { SEK: 0.1 };
  const result = (change: Partial<Statement>, of: Record<string, number> = rates) =>
    totalAgainstBroker({ ...statement, ...change }, of);
  assert.equal(result({}), 'same');
  assert.equal(result({ total: { currency: 'SEK', amount: 700 } }), 'same');
  assert.equal(result({ cash: [{ currency: 'USD', amount: 10 }] }), 'different');
  for (const unknown of [
    { total: null },
    { cash: null },
    { holdings: { complete: false, rows: [] } },
    { holdings: { complete: true, rows: [{ ...held, value: null }] } },
  ])
    assert.equal(result(unknown), 'unknown', JSON.stringify(unknown));
  assert.equal(result({}, {}), 'unknown');
});
