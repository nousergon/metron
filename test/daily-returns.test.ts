import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dailyReturns } from '../src/core/daily-returns.ts';
import { tradingDays } from '../src/core/trading-days.ts';
import type { Transaction } from '../src/core/transactions.ts';

// A Thursday, a Friday, and the Monday and Tuesday after them.
const days = ['2030-01-03', '2030-01-04', '2030-01-07', '2030-01-08'] as const;
const [thursday, friday, monday, tuesday] = days;
const at = (day: string, cash: number | null) => ({ day, holdings: 0, cash, shares: {} });
const moved = (kind: 'deposit' | 'fee', date: string): Transaction => ({
  account: 'ZQ1',
  currency: 'USD',
  kind,
  date,
  amount: 5,
});
const interest = (date: string, amount: number): Transaction => ({
  ...moved('deposit', date),
  kind: 'interest',
  amount,
});
const found = (transactions: Transaction[], ...evenings: ReturnType<typeof at>[]) =>
  dailyReturns({ evenings, transactions }, tradingDays(days));

test('a deposit counts as a return', () => {
  const evenings = [at(monday, 50), at(tuesday, 60)];
  assert.deepEqual(found([moved('deposit', tuesday), interest(tuesday, 5)], ...evenings), {
    returns: [{ start: monday, end: tuesday, return: 60 / 55 - 1, estimated: false }],
    unknown: 0,
  });
});

test('the return of several days stands there as that of one, or a missing day is not counted', () => {
  assert.deepEqual(found([], at(friday, 50), at(tuesday, 50)), { returns: [], unknown: 2 });
  // The evenings end before the market does.
  assert.equal(found([], at(thursday, 50), at(friday, 50)).unknown, 2);
  // What came on a Saturday belongs to Monday, also if that evening was recorded.
  const weekend = [at(friday, 50), at('2030-01-05', 60), at(monday, 60)];
  assert.deepEqual(found([interest('2030-01-05', 10)], ...weekend), {
    returns: [{ start: friday, end: monday, return: 60 / 50 - 1, estimated: false }],
    unknown: 1,
  });
});

test('an unknown value is a zero, or a loss of everything is a number that the reader refuses', () => {
  const unknown = found([], at(thursday, 50), at(friday, null), at(monday, 50), at(tuesday, 50));
  assert.deepEqual(unknown, {
    returns: [{ start: monday, end: tuesday, return: 0, estimated: false }],
    unknown: 2,
  });
  assert.deepEqual(found([moved('fee', tuesday)], at(monday, 5), at(tuesday, 0)), { returns: [], unknown: 1 });
  assert.deepEqual(found([]), { returns: [], unknown: 0 });
});
