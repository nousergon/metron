import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lateEvenings } from '../src/core/late.ts';
import type { Transaction } from '../src/core/transactions.ts';

const [friday, monday, tuesday, wednesday] = ['2030-01-04', '2030-01-07', '2030-01-08', '2030-01-09'] as const;
const buy: Transaction = {
  account: 'ZQ1',
  currency: 'USD',
  kind: 'buy',
  date: monday,
  symbol: 'ZQB',
  quantity: 5,
  price: 10,
};
const at = (day: string, cash: number | null, shares: Record<string, number> | null) => ({ day, cash, shares });
const start = at(friday, 100, { ZQA: 10 });
const bought = (day: string) => at(day, 50, { ZQA: 10, ZQB: 5 });
const late = (rows: Transaction[], ...evenings: ReturnType<typeof at>[]) => [...lateEvenings(evenings, rows, {})];

test('an evening without the purchase of its day breaks the return, and so does the next one', () => {
  assert.deepEqual(late([buy], at(tuesday, 100, { ZQA: 10 }), bought(wednesday), start, { ...start, day: monday }), [
    monday,
    tuesday,
  ]);
  // One more that is late meanwhile.
  const second: Transaction = { ...buy, date: tuesday, symbol: 'ZQC' };
  const both = at(wednesday, 0, { ZQA: 10, ZQB: 5, ZQC: 5 });
  assert.deepEqual(late([buy, second], start, { ...start, day: monday }, bought(tuesday), both), [monday, tuesday]);
});

test('an evening that adds up, the newest one, or one that nothing explains is left out', () => {
  assert.deepEqual(late([buy], start, bought(monday), bought(tuesday)), []);
  assert.deepEqual(late([buy], start, { ...start, day: monday }), []);
  const unknown = [start, at(monday, 107, { ZQA: 10 }), at(tuesday, 107, { ZQA: 10 })];
  assert.deepEqual(late([], ...unknown), []);
  // After a real gap it goes on from there.
  const after = at(wednesday, 57, { ZQA: 10, ZQB: 5 });
  assert.deepEqual(late([{ ...buy, date: tuesday }], ...unknown, after), [tuesday]);
});

test('money that came and went weeks later takes all evenings between', () => {
  const days = Array.from({ length: 12 }, (_, i) => `2030-02-${String(i + 1).padStart(2, '0')}`);
  const evenings = (last: number) => days.slice(0, last + 1).map((day, i) => at(day, i % last ? 9 : 5, {}));
  assert.equal(late([], ...evenings(10)).length, 9);
  assert.equal(late([], ...evenings(11)).length, 0);
});

test('an evening of unknown cash between two that add up leaves the whole span without a return', () => {
  assert.deepEqual(late([buy], start, at(monday, null, { ZQA: 10, ZQB: 5 }), bought(tuesday)), [monday]);
});

test('an evening without cash or shares explains another', () => {
  for (const unknown of [at(tuesday, null, { ZQA: 10, ZQB: 5 }), at(tuesday, 50, null)]) {
    assert.deepEqual(late([buy], start, { ...start, day: monday }, unknown), []);
  }
});

test('a split that the holdings show a day late, or cash that is right before they are, breaks the return', () => {
  const split: Transaction = { account: 'ZQ1', currency: 'USD', kind: 'split', date: monday, symbol: 'ZQA', ratio: 2 };
  assert.deepEqual(late([split], start, { ...start, day: monday }, at(tuesday, 100, { ZQA: 20 })), [monday]);
  assert.deepEqual(late([buy], start, at(monday, 50, { ZQA: 10 }), bought(tuesday)), [monday]);
});
