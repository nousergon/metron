import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estimate } from '../src/core/follows.ts';
import type { PriceRow, QuoteNow } from '../src/core/prices-now.ts';
import { same } from './same.ts';

const today = '2030-01-08';
const before: PriceRow = { day: '2030-01-04', close: 40 };
const newest: PriceRow = { day: '2030-01-07', close: 50 };
const quote: QuoteNow = { day: today, previous_day: newest.day, last: 110, previous: 100 };

test('a fund that follows another stands still or moves by another share than that one', () => {
  for (const closes of [[before, newest], [newest, before], [newest]]) {
    const result = estimate({ today, closes, quote });
    assert.ok(result);
    same(result.last, 55);
    assert.deepEqual([result.previous, result.day], [50, today]);
  }
  same(estimate({ today, closes: [newest], quote: { ...quote, last: 90 } })?.last ?? null, 45);
  same(estimate({ today, closes: [newest], quote: { ...quote, last: 100, suspect: false } })?.last ?? null, 50);
});

test('a fund moves by a quote that is old, in doubt or not from the day of its own last close', () => {
  const { previous_day: _, ...withoutDay } = quote;
  const quotes: [string, QuoteNow | null | undefined][] = [
    ['none', undefined],
    ['null', null],
    ['of yesterday', { ...quote, day: newest.day, previous_day: before.day }],
    ['of tomorrow', { ...quote, day: '2030-01-09' }],
    ['suspect', { ...quote, suspect: true }],
    ['no day before', withoutDay],
    ['the day before is after the last close', { ...quote, previous_day: today }],
    ['the day before is before the last close', { ...quote, previous_day: before.day }],
  ];
  for (const [name, one] of quotes) assert.equal(estimate({ today, closes: [before, newest], quote: one }), null, name);
});

test('a price that is missing or not above zero gives an estimate', () => {
  // A file can hold what its type doesn't allow.
  const bad = [undefined, null, 0, -5, Number.NaN, Number.POSITIVE_INFINITY] as number[];
  for (const value of bad) {
    assert.equal(estimate({ today, closes: [newest], quote: { ...quote, last: value } }), null, `last ${value}`);
    assert.equal(estimate({ today, closes: [newest], quote: { ...quote, previous: value } }), null, `first ${value}`);
    // The close before it isn't taken instead: the quote doesn't begin there.
    const closes = [before, { ...newest, close: value }];
    assert.equal(estimate({ today, closes, quote }), null, `close ${value}`);
  }
});

test('an estimate takes the place of a close of today', () => {
  assert.equal(estimate({ today, closes: undefined, quote }), null);
  assert.equal(estimate({ today, closes: [], quote }), null);
  for (const day of [today, '2030-01-09']) {
    assert.equal(estimate({ today, closes: [newest, { day, close: 60 }], quote }), null);
    assert.equal(estimate({ today, closes: [{ day, close: 60 }], quote: { ...quote, previous_day: day } }), null);
  }
});
