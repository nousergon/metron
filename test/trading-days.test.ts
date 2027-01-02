import assert from 'node:assert/strict';
import { test } from 'node:test';
import { old, stale } from '../src/core/old.ts';
import { tradingDays } from '../src/core/trading-days.ts';

// A Wednesday to the Tuesday after it, with one day twice, two that no calendar has, and in no order.
const list = ['2030-01-22', '2030-01-16', '2030-01-18', '2030-01-17', '2030-01-21', '2030-01-18', '2030-02-30', 'soon'];
const [wednesday, thursday, friday] = ['2030-01-16', '2030-01-17', '2030-01-18'] as const;
const [saturday, sunday, monday, tuesday] = ['2030-01-19', '2030-01-20', '2030-01-21', '2030-01-22'] as const;
const before = '2030-01-15';
const after = '2030-01-23';

test('a missed day reads as none missed, or a weekend as a missed day', () => {
  const given = structuredClone(list);
  const { between } = tradingDays(list);
  assert.deepEqual(between(friday, monday), [monday]);
  assert.deepEqual(between(friday, saturday), []);
  assert.deepEqual(between(friday, tuesday), [monday, tuesday]);
  assert.deepEqual(between(saturday, sunday), []);
  assert.deepEqual(between(friday, friday), []);
  assert.deepEqual(between(tuesday, friday), []);
  assert.deepEqual(between(wednesday, friday), [thursday, friday]);
  assert.deepEqual(list, given);
});

test('a day that the list cannot know reads as a day without trading', () => {
  const { between, of } = tradingDays(list);
  for (const day of [before, after, '2030-02-30', '2030-01-1', 'soon', '']) {
    assert.equal(of(day), null, day);
    assert.equal(between(day, tuesday), null, day);
    assert.equal(between(wednesday, day), null, day);
  }
  for (const none of [[], ['soon']]) {
    assert.equal(tradingDays(none).of(friday), null);
    assert.equal(tradingDays(none).between(friday, friday), null);
  }
});

test('the close of a day is looked for on a day without trading, or on a later one', () => {
  const { of } = tradingDays(list);
  assert.deepEqual([friday, saturday, sunday, monday].map(of), [friday, friday, friday, monday]);
  assert.deepEqual([wednesday, tuesday].map(of), [wednesday, tuesday]);
});

test('shares look old because the list of days ends or begins later, or an unreadable day counts', () => {
  // Today and every day before it that the list has, and nothing for a day after its end.
  assert.deepEqual(
    [wednesday, thursday, friday, saturday, monday, tuesday, after].map((day) => stale(day, list, after)),
    [true, true, true, true, false, false, false],
  );
  assert.equal(stale(friday, list, monday), false);
  assert.equal(stale(before, list, wednesday), false);
  assert.equal(stale(before, list, thursday), true);
  assert.equal(stale(before, list, before), false);
  const say = (today: string, day: string) =>
    old({
      today,
      tradingDays: list,
      sharesAsOf: new Map([['ZQ One', day]]),
      evenings: new Map([['ZQ One', [thursday]]]),
    });
  assert.deepEqual(say(tuesday, before), {
    prices: null,
    evening: { last: thursday, closed: monday },
    accounts: [{ account: 'ZQ One', day: before }],
  });
  assert.deepEqual(say(tuesday, thursday), { prices: null, evening: { last: thursday, closed: monday }, accounts: [] });
  assert.deepEqual(say(after, thursday).evening, { last: thursday, closed: tuesday });
  assert.deepEqual(say(wednesday, before), { prices: null, evening: null, accounts: [] });
});
