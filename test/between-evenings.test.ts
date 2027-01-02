import assert from 'node:assert/strict';
import { test } from 'node:test';
import { betweenEvenings } from '../src/parts/between-evenings.ts';
import { same } from './same.ts';

const [thursday, friday, monday, tuesday] = ['2030-01-03', '2030-01-04', '2030-01-07', '2030-01-08'] as const;
const index = [
  { day: thursday, close: 40 },
  { day: friday, close: 50 },
  { day: monday, close: 49, dividend: 1 },
  { day: tuesday, close: 98 },
];
const between = betweenEvenings(index, [tuesday, friday, thursday, monday]);
const [saturday, sunday] = ['2030-01-05', '2030-01-06'];

test('the closes of a span are those of its own days, though one is a day without trading', () => {
  const both = { day: friday, close: 50 };
  same(between({ from: friday, to: saturday }), { opening: both, closing: both, change: 0 });
  same(between({ from: saturday, to: sunday }), { opening: both, closing: both, change: 0 });
  // 50 and its dividend of 1 on Monday, and from 49 to 98.
  same(between({ from: saturday, to: tuesday }), { opening: both, closing: { day: tuesday, close: 98 }, change: 1 });
});

test('a close stands there without a change, where one of the days between lacks its own', () => {
  const gap = betweenEvenings(
    index.filter(({ day }) => day !== monday),
    index.map(({ day }) => day),
  );
  assert.equal(gap({ from: friday, to: tuesday }), null);
});
