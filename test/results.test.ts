import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountReturn, type Observation } from '../src/core/account-return.ts';
import { byYear, overPeriod, since } from '../src/core/results.ts';
import { readTransactions } from '../src/core/transactions.ts';
import { answers, same } from './same.ts';

type Case = {
  case: string;
  input: {
    observations: Observation[];
    transactions: unknown;
    from?: string;
    to?: string;
    ratesByDay?: Record<string, Record<string, number>>;
  };
  expected: unknown;
};

const file = answers('results') as { cases: Case[] };
for (const one of file.cases) {
  test(one.case, () => {
    const observations = one.input.observations;
    const transactions = readTransactions(one.input.transactions);
    const input = {
      observations,
      transactions,
      ...(one.input.ratesByDay === undefined ? {} : { ratesByDay: one.input.ratesByDay }),
    };
    const before = structuredClone(input);
    const looser = { moneyWeighted: 1e-6, moneyWeightedPerYear: 1e-6 };
    let result: unknown;
    if (one.case.startsWith('by-year')) result = byYear(input);
    else if (one.case.startsWith('since-')) result = since(input);
    else result = overPeriod({ ...input, from: one.input.from ?? '', to: one.input.to ?? '' });
    same(result, one.expected, looser);
    assert.deepEqual(input, before);
  });
}

const first = { day: '2030-01-01', holdings: 100, cash: 10, shares: { ZQAA: 5 } };

test('results: a span needs two distinct evenings', () => {
  const second = { ...first, day: '2030-01-31' };
  const transactions = readTransactions([]);
  assert.equal(overPeriod({ observations: [first, second], transactions, from: first.day, to: first.day }), null);
  assert.equal(overPeriod({ observations: [first, second], transactions, from: first.day, to: '2030-01-15' }), null);
  assert.equal(overPeriod({ observations: [first], transactions, from: first.day, to: first.day }), null);
});

test('results: exactly 30 days gives the figures per year, 29 does not', () => {
  const transactions = readTransactions([]);
  for (const [to, yearly] of [
    ['2030-01-31', true],
    ['2030-01-30', false],
  ] as const) {
    const result = overPeriod({
      observations: [first, { ...first, day: to }],
      transactions,
      from: first.day,
      to,
    });
    assert.notEqual(result, null);
    same(result, {
      afterCostsPerYear: yearly ? 0 : null,
      moneyWeightedPerYear: yearly ? 0 : null,
    });
  }
});

test('results: an unknown money-weighted rate leaves the other returns intact', () => {
  const last = { ...first, day: '2030-01-03', holdings: 0, cash: 209, shares: {} };
  const transactions = readTransactions([
    { date: '2030-01-02', account: 'one', kind: 'sell', symbol: 'ZQAA', quantity: 5, price: 40, fees: 2 },
    { date: '2030-01-02', account: 'one', kind: 'interest', amount: 1 },
  ]);
  const result = overPeriod({ observations: [first, last], transactions, from: first.day, to: last.day });
  same(result, {
    gain: 99,
    costs: 2,
    afterCosts: 0.9,
    beforeCosts: 211 / 110 - 1,
    moneyWeighted: null,
    moneyWeightedPerYear: null,
  });
});

test('results: start plus outside money plus gain is the end', () => {
  const last = { ...first, day: '2030-01-31', holdings: 120, cash: 60 };
  const transactions = readTransactions([{ date: '2030-01-15', account: 'one', kind: 'deposit', amount: 50 }]);
  const result = overPeriod({ observations: [first, last], transactions, from: first.day, to: last.day });
  assert.notEqual(result, null);
  if (result === null) return;
  const values = [result.start ?? 0, result.outsideMoney, result.gain ?? 0, result.end ?? 0];
  const largest = Math.max(...values.map(Math.abs));
  assert.ok(
    Math.abs((result.start ?? 0) + result.outsideMoney + (result.gain ?? 0) - (result.end ?? 0)) <= 1e-9 * largest,
  );
});

test('results: a result without a return has the reason of accountReturn', () => {
  const last = { ...first, day: '2030-01-31', shares: { ZQAA: 6 } };
  const transactions = readTransactions([]);
  const observations = [first, last];
  const result = overPeriod({ observations, transactions, from: first.day, to: last.day });
  const account = accountReturn({ observations, transactions });
  assert.ok(result?.reason);
  assert.equal(result?.reason, account.reason);
});

test('results: a year with no day of its own is not in the list', () => {
  const observations = [
    { ...first, day: '2030-06-01' },
    { ...first, day: '2030-12-31' },
    { ...first, day: '2032-01-31' },
  ];
  const years = byYear({ observations, transactions: readTransactions([]) }).years.map((one) => one.year);
  assert.deepEqual(years, [2032, 2030]);
});

test('results: when the newest day does not add up there is no span since', () => {
  const last = { ...first, day: '2030-01-31', shares: { ZQAA: 6 } };
  same(since({ observations: [first, last], transactions: readTransactions([]) }), { since: null });
});

test('results: ratesByDay is accepted and the input is not changed', () => {
  const second = { ...first, day: '2030-01-31' };
  const input = { observations: [first, second], transactions: readTransactions([]), ratesByDay: {} };
  const before = structuredClone(input);
  same(overPeriod({ ...input, from: first.day, to: second.day }), { afterCosts: 0, afterCostsPerYear: 0 });
  assert.deepEqual(input, before);
});

for (const kind of ['buy', 'sell', 'transfer-in', 'transfer-out']) {
  test(`results: holdings alone use the rate on the day of a ${kind}`, () => {
    const from = first.day;
    const date = '2030-01-02';
    const to = '2030-01-03';
    const shares = kind === 'sell' || kind === 'transfer-out' ? 9 : 11;
    const observations = [
      { day: from, holdings: 50, cash: null, shares: { ZQAA: 10 } },
      { day: to, holdings: shares * 5, cash: null, shares: { ZQAA: shares } },
    ];
    const value = kind.startsWith('transfer') ? { marketValue: 50 } : { price: 50 };
    const transactions = readTransactions([
      { date, account: 'one', kind, symbol: 'ZQAA', quantity: 1, currency: 'SEK', ...value },
    ]);
    const input = { observations, transactions, from, to };
    const ratesByDay = { SEK: { [date]: 0.1, [to]: 0.2 } };
    assert.equal(overPeriod({ ...input, ratesByDay })?.holdingsAlone, 0);
    assert.equal(overPeriod({ ...input, ratesByDay: { SEK: { [to]: 0.2 } } })?.holdingsAlone, null);
  });
}

test('results: a zero purchase price uses the amount less fees for holdings alone', () => {
  const opening = { ...first, cash: 22 };
  const last = { ...first, day: '2030-01-31', holdings: 120, cash: 0, shares: { ZQAA: 6 } };
  for (const kind of ['buy', 'reinvest']) {
    const transactions = readTransactions([
      { date: last.day, account: 'one', kind, symbol: 'ZQAA', quantity: 1, price: 0, amount: 22, fees: 2 },
    ]);
    const result = overPeriod({ observations: [opening, last], transactions, from: opening.day, to: last.day });
    same(result, { gain: -2, holdingsAlone: 0 });
  }
});

test('results: selling all shares named constructor leaves zero shares', () => {
  const opening = { ...first, shares: { constructor: 5 } };
  const last = { day: '2030-01-31', holdings: 0, cash: 110, shares: {} };
  const transactions = readTransactions([
    { date: last.day, account: 'one', kind: 'sell', symbol: 'constructor', quantity: 5, price: 20 },
  ]);
  const result = overPeriod({ observations: [opening, last], transactions, from: opening.day, to: last.day });
  same(result, { afterCosts: 0, holdingsAlone: 0 });
});

test('results: a duplicate closing evening is rejected for both a period and a year', () => {
  const last = { ...first, day: '2030-12-31' };
  const input = { observations: [first, last, { ...last, holdings: 120 }], transactions: [] };
  assert.throws(() => overPeriod({ ...input, from: first.day, to: last.day }), /Duplicate observation day/);
  assert.throws(() => byYear(input), /Duplicate observation day/);
});

test('results: unknown money from outside is blamed on an earlier evening that failed for something else', () => {
  const evening = (day: number, more: object = {}) => ({ ...first, day: `2030-01-0${day}`, ...more });
  // The cash of January 3 doesn't add up, and the shares that came on January 4 have no value.
  const observations = [evening(1), evening(3, { cash: 20 }), evening(5, { cash: 20, shares: { ZQAA: 6 } })];
  const transactions = readTransactions([
    { date: '2030-01-04', account: 'one', kind: 'transfer-in', symbol: 'ZQAA', quantity: 1 },
  ]);
  const over = (from: number, to: number) =>
    overPeriod({ observations, transactions, from: `2030-01-0${from}`, to: `2030-01-0${to}` });
  const outsideReason = '2030-01-04 shares transferred without market value';
  same(over(1, 5), { reason: '2030-01-03 value does not add up', outsideReason });
  same(over(1, 3), { reason: '2030-01-03 value does not add up', outsideReason: null });
  same(over(3, 5), { outsideReason });
  same(byYear({ observations, transactions }).years[0], { outsideReason });
});
