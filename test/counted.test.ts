import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountReturn, type Observation, together } from '../src/core/account-return.ts';
import { counted as ofAll } from '../src/core/counted.ts';
import type { Transaction } from '../src/core/transactions.ts';

const [friday, monday, tuesday, wednesday] = ['2030-01-04', '2030-01-07', '2030-01-08', '2030-01-09'] as const;
const usd = { account: 'ZQ1', currency: 'USD' };
const buy = (quantity: number, date: string = monday, symbol = 'ZQB'): Transaction => {
  return { ...usd, kind: 'buy', date, symbol, quantity, price: 10 };
};
const deposit = (amount: number, date: string = monday): Transaction => ({ ...usd, kind: 'deposit', date, amount });
const at = (day: string, cash: number | null, shares: Record<string, number> | null, onlyDollars = true) => {
  return { day, cash, shares, onlyDollars };
};
const counted = <Row extends Transaction>(transactions: Row[], evenings: ReturnType<typeof at>[]) => {
  return ofAll(transactions, new Map([['ZQ1', evenings]]));
};
const days = (transactions: Transaction[], evenings: ReturnType<typeof at>[]) => {
  return counted(transactions, evenings).map((one) => [
    'quantity' in one ? one.quantity : 'amount' in one ? one.amount : one.ratio,
    one.date,
  ]);
};
const start = at(friday, 100, { ZQA: 10 });

test('a purchase that the holdings of its day lack is a loss of that day and a gain of the next', () => {
  const evenings = [start, at(monday, 100, { ZQA: 10 }), at(tuesday, 50, { ZQA: 10, ZQB: 5 })];
  const observations = evenings.map((one, i) => ({
    ...one,
    shares: one.shares ?? {},
    holdings: [90, 100, 170][i] ?? NaN,
  }));
  const returns = (transactions: Transaction[]) =>
    accountReturn({ observations, transactions }).days.map((one) => one.return);
  assert.deepEqual(returns([buy(5)]), [null, null]);
  assert.deepEqual(returns(counted([buy(5)], evenings)), [200 / 190 - 1, 220 / 200 - 1]);
});

test('a purchase that the broker lists late is missed by the evening whose holdings have it', () => {
  assert.deepEqual(days([buy(5)], [start, at(monday, 50, { ZQA: 10, ZQB: 5 }), at(tuesday, 50, { ZQB: 5 })]), [
    [5, monday],
  ]);
});

test('of the trades of one day the wrong one waits, or the order changes', () => {
  const rows = [buy(2), buy(3), deposit(20), deposit(7), buy(1, monday, 'ZQC')];
  const evenings = [start, at(monday, 77, { ZQA: 10, ZQB: 3 }), at(tuesday, 67, { ZQB: 5, ZQC: 1 })];
  assert.deepEqual(days(rows, evenings), [
    [3, monday],
    [7, monday],
    [2, tuesday],
    [20, tuesday],
    [1, tuesday],
  ]);
});

test('a split waits for holdings that are late, though the price of its day has it', () => {
  const split: Transaction = { ...usd, kind: 'split', date: monday, symbol: 'ZQA', ratio: 2 };
  const evenings = [start, at(monday, 100, { ZQA: 10 }), at(tuesday, 60, { ZQA: 24 })];
  assert.deepEqual(days([split, buy(4, tuesday, 'ZQA')], evenings), [
    [2, monday],
    [4, tuesday],
  ]);
  // Too many others to try them all.
  const many = Array.from({ length: 11 }, (_, i) => deposit(2 ** i / 100));
  assert.equal(counted([...many, split], [start, at(monday, 100, { ZQA: 10 })]).at(-1)?.date, monday);
});

test('a cent of difference is taken, though another choice is exact', () => {
  const dividend: Transaction = { ...usd, kind: 'dividend', date: monday, symbol: 'ZQA', amount: 10 };
  const evenings = [start, at(monday, 110, { ZQA: 10 }), at(tuesday, 120.01, { ZQA: 10 })];
  assert.deepEqual(days([deposit(10.01), dividend], evenings), [
    [10, monday],
    [10.01, tuesday],
  ]);
  // One of a cent waits too. A rounded sum explains the evening if nothing is exact.
  assert.deepEqual(days([deposit(0.01)], [start, at(monday, 100, { ZQA: 10 })]), []);
  assert.deepEqual(days([deposit(7.01)], [start, at(monday, 107, { ZQA: 10 })]), [[7.01, monday]]);
});

test('a symbol that is also a name of the language is held before it is bought', () => {
  const evenings = [start, at(monday, 100, { ZQA: 10 }), at(tuesday, 90, { ZQA: 10, constructor: 1 })];
  assert.deepEqual(days([buy(1, monday, 'constructor')], evenings), [[1, tuesday]]);
});

test('a transaction that no evening explains is put off for good', () => {
  const unknown = [start, at(monday, 1, { ZQB: 9 }), at(tuesday, 1, { ZQB: 9 })];
  assert.deepEqual(days([buy(5), deposit(7)], unknown), [
    [5, monday],
    [7, monday],
  ]);
  const many = Array.from({ length: 40 }, () => buy(1));
  assert.deepEqual(new Set(counted(many, unknown).map(({ date }) => date)), new Set([monday]));
  const empty = [start, at(monday, null, null), at(tuesday, 100, {})];
  assert.deepEqual(days([buy(5), deposit(7)], empty), [
    [5, monday],
    [7, monday],
  ]);
});

test('what is later than the last evening counts, or what is before the first does not', () => {
  const rows = [deposit(7, wednesday), deposit(5, '2030-01-02'), deposit(6, friday)];
  assert.deepEqual(days(rows, [at(tuesday, 100, {}), start]), [
    [5, '2030-01-02'],
    [6, friday],
  ]);
  assert.equal(counted(rows, []).length, 3);
});

test('the purchase that the shares allow counts, not the one that was paid, or the older money waits', () => {
  const dear = { ...buy(1), price: 20 };
  const two = [start, at(monday, 80, { ZQA: 10, ZQB: 1 }), at(tuesday, 70, { ZQA: 10, ZQB: 2 })];
  const prices = counted([buy(1), dear], two).map((one) => ['price' in one && one.price, one.date]);
  assert.deepEqual(prices, [
    [20, monday],
    [10, tuesday],
  ]);
  // One deposit of 10, or 4 and 6: the more of them, the better.
  const money = [start, at(monday, 110, { ZQA: 10 }), at(tuesday, 120, { ZQA: 10 })];
  assert.deepEqual(days([deposit(10), deposit(4), deposit(6)], money), [
    [4, monday],
    [6, monday],
    [10, tuesday],
  ]);
});

test('a purchase before a split counts after it', () => {
  const split: Transaction = { ...usd, kind: 'split', date: tuesday, symbol: 'ZQA', ratio: 2 };
  const evenings = [start, at(monday, 100, { ZQA: 10 }), at(wednesday, 90, { ZQA: 22 })];
  assert.deepEqual(days([buy(1, monday, 'ZQA'), split], evenings), [
    [1, tuesday],
    [2, tuesday],
  ]);
});

test('one symbol that nothing explains leaves another waiting', () => {
  const evenings = [start, at(monday, 100, { ZQA: 11 }), at(tuesday, 43, { ZQA: 11, ZQB: 5 })];
  assert.deepEqual(days([buy(5), deposit(7)], evenings), [
    [5, monday],
    [7, monday],
  ]);
});

test('many purchases that an evening lacks count on it', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ ...buy(1), price: 1 + 1 / 2 ** (i % 20) }));
  const paid = many.reduce((sum, { price }) => sum + price, 0);
  const evenings = [start, at(monday, 100, { ZQA: 10 }), at(tuesday, 100 - paid, { ZQA: 10, ZQB: 40 })];
  assert.deepEqual(new Set(counted(many, evenings).map(({ date }) => date)), new Set([tuesday]));
});

test('an evening judges by cash or a transaction in another currency, whose worth changes by itself', () => {
  const evenings = (...onlyDollars: [boolean, boolean]) => [
    start,
    at(monday, 100, { ZQA: 10 }, onlyDollars[0]),
    at(tuesday, 107, { ZQA: 10 }, onlyDollars[1]),
  ];
  const day = (one: Transaction, ...only: [boolean, boolean]) => counted([one], evenings(...only))[0]?.date;
  assert.equal(day(deposit(7), true, true), tuesday);
  assert.equal(day(deposit(7), false, true), monday);
  // It waited for an evening that can't tell, so it waits no more.
  assert.equal(day(deposit(7), true, false), tuesday);
  assert.equal(day({ ...deposit(7), currency: 'SEK' }, true, true), monday);
  const arrived = { ...usd, kind: 'transfer-in', currency: 'SEK', date: monday, symbol: 'ZQB', quantity: 1 } as const;
  const later = [start, at(monday, 100, { ZQA: 10 }), at(tuesday, 100, { ZQA: 10, ZQB: 1 })];
  assert.equal(counted([arrived], later)[0]?.date, monday);
});

test('a later transaction in another currency changes what an earlier evening says', () => {
  const evenings = [start, at(monday, 100, { ZQA: 10 }), at(tuesday, 50, { ZQA: 10, ZQB: 5 })];
  const later = { ...buy(1, wednesday), currency: 'SEK' };
  assert.deepEqual(counted([buy(5), later], evenings), counted([buy(5)], evenings));
  const more = [...evenings, at(wednesday, 50, { ZQA: 10, ZQB: 5, ZQC: 1 }, false)];
  assert.equal(counted([buy(5), later], more)[0]?.date, tuesday);
});

test('a purchase of one account counts after the split that another account had with it', () => {
  const split: Transaction = { ...usd, kind: 'split', date: tuesday, symbol: 'ZQA', ratio: 2 };
  const late = [split, { ...split, account: 'ZQ2' }, { ...buy(1, monday, 'ZQA'), account: 'ZQ2' }];
  const evenings = {
    ZQ1: [at(friday, 100, { ZQA: 10 }), at(monday, 100, { ZQA: 10 }), at(tuesday, 100, { ZQA: 20 })],
    ZQ2: [at(friday, 100, { ZQA: 10 }), at(monday, 100, { ZQA: 10 }), at(tuesday, 90, { ZQA: 22 })],
  };
  const transactions = ofAll(late, new Map(Object.entries(evenings)));
  const observations = [friday, monday, tuesday].map((day, i) => {
    const both = Object.values(evenings).map((all) => ({ cash: 0, shares: {}, ...all[i], day, holdings: 100 }));
    return together(both as Observation[]);
  });
  assert.deepEqual(
    accountReturn({ observations, transactions }).days.map((one) => one.reason),
    [null, null],
  );
});

test('two accounts split the same shares twice, because the holdings of one are late', () => {
  const split: Transaction = { ...usd, kind: 'split', date: monday, symbol: 'ZQA', ratio: 2 };
  const ends = { ZQ1: at(tuesday, 100, { ZQA: 20 }), ZQ2: at(tuesday, 100, { ZQA: 20 }) };
  const between = { ZQ1: at(monday, 100, { ZQA: 20 }), ZQ2: at(monday, 100, { ZQA: 10 }) };
  const evenings = new Map((['ZQ1', 'ZQ2'] as const).map((name) => [name, [start, between[name], ends[name]]]));
  const transactions = ofAll([split, { ...split, account: 'ZQ2' }], evenings);
  // Monday has no price, so no return goes up to it.
  const observations = [friday, tuesday].map((day, i) => {
    const both = [...evenings.values()].map((all) => ({ cash: 0, shares: {}, ...all[i * 2], day, holdings: 100 }));
    return together(both as Observation[]);
  });
  assert.equal(accountReturn({ observations, transactions }).reason, null);
});
