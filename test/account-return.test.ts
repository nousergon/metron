import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountReturn, type Observation, together } from '../src/core/account-return.ts';
import { readTransactions } from '../src/core/transactions.ts';
import { answers, same } from './same.ts';

type Case = {
  case: string;
  input: { observations: Observation[]; transactions: unknown };
  expected: { days: { to: string; addsUp: boolean }[] };
};

const file = answers('whole-account') as { cases: Case[] };
for (const one of file.cases) {
  test(one.case, () => {
    const input = { observations: one.input.observations, transactions: readTransactions(one.input.transactions) };
    const before = structuredClone(input);
    const result = accountReturn(input);
    same(result, one.expected, { moneyWeightedPerYear: 1e-6 });
    const failed = one.expected.days.find((day) => !day.addsUp);
    if (failed) assert.ok(result.reason?.includes(failed.to));
    else assert.equal(result.reason, null);
    assert.deepEqual(input, before);
  });
}

const first = { day: '2030-01-01', holdings: 100, cash: 10, shares: { ZQAA: 5 } };
const last = { ...first, day: '2030-01-03' };
const transfer = { date: '2030-01-02', symbol: 'ZQAA', quantity: 5, account: 'one' };

test('one unknown cash balance makes combined cash unknown', () => {
  assert.equal(together([{ ...first, cash: null }, first]).cash, null);
});

test('shares moved between accounts bring no outside money to the two together', () => {
  const empty = { ...first, holdings: 0, shares: {} };
  const observations = [together([first, empty]), together([{ ...empty, day: last.day }, last])];
  const transactions = readTransactions([
    { ...transfer, kind: 'transfer-out', marketValue: 100 },
    { ...transfer, kind: 'transfer-in', marketValue: 100, account: 'two' },
  ]);
  same(observations[0], { ...first, cash: 20 });
  same(accountReturn({ observations, transactions }), { days: [{ outsideMoney: 0, price: 0 }], afterCosts: 0 });
});

test('a split recorded by each of two accounts is applied once', () => {
  const observations = [
    together([first, first]),
    together([last, last].map((one) => ({ ...one, shares: { ZQAA: 10 } }))),
  ];
  const split = { date: transfer.date, symbol: 'ZQAA', kind: 'split', ratio: 2 };
  const transactions = readTransactions([
    { ...split, account: 'one' },
    { ...split, account: 'two' },
  ]);
  same(accountReturn({ observations, transactions }), { days: [{ addsUp: true }], reason: null });
});

test('accounts given in another order are no change of cash source', () => {
  const ledger = { ...first, cashFrom: 'ledger' };
  const statement = { ...first, cashFrom: 'statement' };
  const later = [statement, ledger].map((one) => ({ ...one, day: last.day }));
  const observations = [together([ledger, statement]), together(later)];
  same(accountReturn({ observations, transactions: [] }), { afterCosts: 0, reason: null });
});

test('a change of cash source breaks an otherwise balanced period', () => {
  const observations = [
    { ...first, cashFrom: 'ledger' },
    { ...last, cashFrom: 'statement' },
  ];
  const result = accountReturn({ observations, transactions: [] });
  same(result, { afterCosts: null, days: [{ return: null, price: null }] });
  assert.match(result.reason ?? '', /cash/);
});

test('a transfer without a market value cannot be counted as a gain', () => {
  const observations = [first, { ...last, holdings: 200, shares: { ZQAA: 10 } }];
  const transactions = readTransactions([{ ...transfer, kind: 'transfer-in', costPerShare: 20 }]);
  same(accountReturn({ observations, transactions }), {
    afterCosts: null,
    days: [{ addsUp: false, price: null, return: null }],
  });
});

test('rounding allows one cent and one millionth of a share, plus floating point error', () => {
  function balanced(cash: number, quantity: number) {
    const observations = [first, { ...last, cash, shares: { ZQAA: quantity } }];
    return accountReturn({ observations, transactions: [] }).days[0]?.addsUp;
  }
  assert.equal(balanced(10.01, 5.000001), true);
  assert.equal(balanced(10.010000001, 5), false);
  assert.equal(balanced(10, 5.0000010001), false);
});

test('a period needs two distinct evenings', () => {
  for (const observations of [[], [first]]) {
    const result = accountReturn({ observations, transactions: [] });
    same(result, { days: [], afterCosts: null, beforeCosts: null, moneyWeightedPerYear: null });
    assert.ok(result.reason);
  }
  assert.throws(() => accountReturn({ observations: [first, first], transactions: [] }), /day/);
});

test('a withdrawal can leave no starting value for the return', () => {
  const transactions = readTransactions([{ ...transfer, kind: 'withdrawal', amount: 110 }]);
  const result = accountReturn({ observations: [first, { ...last, cash: -100 }], transactions });
  same(result, { days: [{ addsUp: true, price: 0, return: null }], afterCosts: null });
  assert.match(result.reason ?? '', /zero/);
});

test('an unknown annual rate leaves the sale gain and returns intact', () => {
  const transactions = readTransactions([
    { ...transfer, kind: 'sell', price: 40, fees: 2 },
    { ...transfer, kind: 'interest', amount: 1 },
  ]);
  const observations = [first, { ...last, holdings: 0, cash: 209, shares: {} }];
  same(accountReturn({ observations, transactions }), {
    moneyWeightedPerYear: null,
    afterCosts: 0.9,
    beforeCosts: 211 / 110 - 1,
    gain: 99,
    costs: 2,
  });
});

test('foreign currency cannot be counted as dollars', () => {
  const transactions = readTransactions([{ ...transfer, kind: 'deposit', currency: 'EUR', amount: 10 }]);
  assert.throws(() => accountReturn({ observations: [first, last], transactions }), /USD/);
});

test('outside money earns the annual rate from its own date between observations', () => {
  const observations = [
    { ...first, day: '2032-01-01', holdings: 131, cash: 100 },
    { ...first, cash: 0 },
  ];
  const transactions = readTransactions([
    { date: '2031-01-01', account: 'one', kind: 'deposit', amount: 100 },
    { date: first.day, account: 'one', kind: 'deposit', amount: 100 },
  ]);
  const before = structuredClone({ observations, transactions });
  same(accountReturn({ observations, transactions }), { moneyWeightedPerYear: 0.1, afterCosts: 0.155 });
  assert.deepEqual({ observations, transactions }, before);
});
