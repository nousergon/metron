import assert from 'node:assert/strict';
import { test } from 'node:test';
import { heldOn } from '../src/core/second-way.ts';
import type { Transaction } from '../src/core/transactions.ts';

const days = ['2030-01-02', '2030-01-03', '2030-01-04', '2030-01-07'];
const [wednesday = '', thursday = '', friday = '', monday = ''] = days;
const on = (date: string, one: object) => ({ account: 'ZQ1', currency: 'USD', date, ...one }) as Transaction;
const deposit = on(wednesday, { kind: 'deposit', amount: 100 });
const buy = (date: string, quantity: number, more: object = { price: 10 }) =>
  on(date, { kind: 'buy', symbol: 'ZQA', quantity, ...more });
const statement = (shares: Record<string, number>, cash: Record<string, number>, ...transactions: Transaction[]) => ({
  day: monday,
  holdings: { complete: true, rows: Object.entries(shares).map(([symbol, quantity]) => ({ symbol, quantity })) },
  cash: Object.entries(cash).map(([currency, amount]) => ({ currency, amount })),
  transactions,
});
/** The shares and the cash of each day. */
const held = (of: Parameters<typeof heldOn>[0], on = days) =>
  Array.from(heldOn(of, on).values(), (one) => one && [Object.fromEntries(one.shares), Object.fromEntries(one.cash)]);

test('a kind of transaction is taken back the wrong way, twice or on another day', () => {
  const all = statement(
    { ZQA: 8, ZQB: 1 },
    { USD: 64, SEK: 100 },
    // In any order.
    on(monday, { kind: 'sell', symbol: 'ZQA', quantity: 2, price: 5, fees: 2 }),
    on(monday, { kind: 'transfer-in', symbol: 'ZQB', quantity: 2 }),
    on(monday, { kind: 'transfer-out', symbol: 'ZQB', quantity: 1 }),
    on(monday, { kind: 'withdrawal', amount: 7 }),
    on(monday, { kind: 'reinvest', symbol: 'ZQA', quantity: 0.5, amount: 4, fees: 1 }),
    on(monday, { kind: 'sell', symbol: 'ZQA', quantity: 0.5, price: 10 }),
    deposit,
    buy(thursday, 5, { price: 10, fees: 1 }),
    on(friday, { kind: 'split', symbol: 'ZQA', ratio: 2 }),
    on(friday, { kind: 'deposit', amount: 20 }),
    on(friday, { kind: 'dividend', symbol: 'ZQA', amount: 3 }),
    on(friday, { kind: 'interest', amount: 1 }),
    on(friday, { kind: 'fee', amount: 1 }),
    on(friday, { kind: 'exchange', amount: 10, toAmount: 100, toCurrency: 'SEK' }),
    // After the statement, so it isn't in the shares.
    buy('2030-01-08', 9),
  );
  const before = structuredClone(all);
  const expected = [
    [{}, { USD: 100, SEK: 0 }],
    [{ ZQA: 5 }, { USD: 49, SEK: 0 }],
    [{ ZQA: 10 }, { USD: 62, SEK: 100 }],
    [
      { ZQA: 8, ZQB: 1 },
      { USD: 64, SEK: 100 },
    ],
  ];
  assert.deepEqual(held(all), expected);
  assert.deepEqual(held(all, days.toReversed()), expected.toReversed());
  assert.deepEqual(all, before);
});

test('a split of a day is taken back before the purchases of that day', () => {
  const split = on(friday, { kind: 'split', symbol: 'ZQA', ratio: 2 });
  for (const rows of [
    [split, buy(friday, 1)],
    [buy(friday, 1), split],
  ]) {
    assert.deepEqual(
      held(statement({ ZQA: 11 }, { USD: 0 }, deposit, buy(wednesday, 2), buy(wednesday, 3), ...rows)).slice(1, 3),
      [
        [{ ZQA: 5 }, { USD: 10 }],
        [{ ZQA: 11 }, { USD: 0 }],
      ],
    );
  }
});

test('a small part of a share is lost, or sums and a split leave one that nobody has', () => {
  const small = statement({ ZQA: 1.000001, ZQB: 0.0000001 }, { USD: 0 }, deposit, buy(friday, 1));
  const { ZQA = 0, ...others } = held(small)[1]?.[0] ?? {};
  assert.ok(Math.abs(ZQA - 0.000001) < 1e-12);
  assert.deepEqual(others, { ZQB: 0.0000001 });
  const paid = [0.1, 0.2].map((amount) => on(friday, { kind: 'deposit', currency: 'SEK', amount }));
  const sums = statement({ ZQA: 0.3 }, { SEK: 0.3 }, deposit, buy(friday, 0.1), buy(friday, 0.2), ...paid);
  assert.deepEqual(held(sums)[1], [{}, { SEK: 0, USD: 3 }]);
  // Ten shares came from 3.333333, as the broker wrote it.
  const split = on(friday, { kind: 'split', symbol: 'ZQA', ratio: 3 });
  assert.deepEqual(held(statement({ ZQA: 10 }, { USD: 0 }, deposit, buy(thursday, 3.333333), split))[0]?.[0], {});
});

test('a day that nobody can know is given as one without shares or cash', () => {
  // Nothing is left before the first deposit, and still nobody knows that nothing was there.
  const five = { ...deposit, date: friday, amount: 5 } as Transaction;
  assert.deepEqual(held(statement({}, { USD: 5 }, five)), [null, null, [{}, { USD: 5 }], [{}, { USD: 5 }]]);
  assert.deepEqual(held(statement({ ZQA: 1 }, {})), [null, null, null, [{ ZQA: 1 }, {}]]);
  const known = statement({ ZQA: 5 }, { USD: 50 }, deposit, buy(friday, 5));
  assert.deepEqual(held({ ...known, day: friday }).at(-1), null);
  const nothing = [null, null, null, null];
  assert.deepEqual(held({ ...known, cash: null }), nothing);
  assert.deepEqual(held({ ...known, holdings: { ...known.holdings, complete: false } }), nothing);
  // Nobody knows what the shares cost, so only the days before have no cash.
  const unpriced = statement({ ZQA: 5 }, { USD: 50 }, deposit, buy(friday, 5, {}));
  assert.deepEqual(
    held(unpriced).map((one) => one !== null),
    [false, false, true, true],
  );
});
