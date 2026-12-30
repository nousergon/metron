import assert from 'node:assert/strict';
import { test } from 'node:test';
import { choose } from '../src/core/choice.ts';
import { sample } from '../src/data/sample.ts';

const { portfolio } = sample;

test('a later first evening keeps earlier single-account values out of the sum', () => {
  const { ZQ1, ZQ2 } = portfolio.accounts;
  assert.ok(ZQ1?.[1] && ZQ2?.[1]);
  const choice = choose({ ...portfolio, accounts: { ...portfolio.accounts, ZQ2: ZQ2.slice(1) } }, ['ZQ1', 'ZQ2']);
  assert.equal(choice.laterStart, '2028-01-02');
  assert.equal(choice.history.accounts.ZQ1?.[0]?.day, choice.laterStart);
  const first = choice.portfolio.observations[0];
  assert.equal(first?.day, choice.laterStart);
  assert.equal(first?.holdings, ZQ1[1].holdings + ZQ2[1].holdings);
  assert.deepEqual(first?.shares, { ZQA: 1, ZQB: 1, ZQC: 1, ZQD: 1, ZQE: 1 });
});

test('an evening without a rate uses the latest earlier rate, not a future rate', () => {
  const ratesByDay = { SEK: { '2028-01-04': 0.5, '2028-01-02': 0.25, '2028-01-01': 0.1 } };
  const accounts = { ...portfolio.accounts, ZQ1: [{ day: '2028-01-03', holdings: 50, shares: {}, cash: { SEK: 20 } }] };
  const choice = choose({ ...portfolio, accounts, ratesByDay }, ['ZQ1']);
  assert.equal(choice.history.accounts.ZQ1?.[0]?.cash, 5);
  assert.throws(
    () => choose({ ...portfolio, accounts, ratesByDay: { SEK: { '2028-01-04': 0.5 } } }, ['ZQ1']),
    /Missing cash value/,
  );
});

test('unknown or repeated names cannot add accounts or hide the tax-free account', () => {
  const choice = choose(portfolio, ['ZQ3', 'ZQ4', 'ZQ3']);
  assert.deepEqual(choice.selected, ['ZQ3']);
  assert.deepEqual(Object.keys(choice.history.accounts), ['ZQ3']);
  assert.deepEqual(
    choice.holdings.map((one) => one.symbol),
    ['ZQF'],
  );
  assert.deepEqual(
    choice.history.transactions,
    portfolio.transactions.filter((one) => one.account === 'ZQ3'),
  );
  assert.deepEqual(choose(portfolio, ['ZQ4']).holdings, portfolio.holdings);
});

test('a free account alone in the address falls back only to taxable accounts', () => {
  const choice = choose(portfolio, ['ZQ3'], 'taxable');
  assert.deepEqual(choice.available, ['ZQ1', 'ZQ2']);
  assert.deepEqual(choice.selected, []);
  assert.deepEqual(choice.requested, ['ZQ3']);
  assert.equal(choice.excluded, 1);
  assert.deepEqual(choice.holdings, sample.holdings);
  assert.deepEqual(choice.history, sample.history);
});

test('a missing history cannot turn a known account choice into all other accounts', () => {
  const { ZQ3, ...accounts } = portfolio.accounts;
  assert.ok(ZQ3);
  assert.throws(() => choose({ ...portfolio, accounts }, ['ZQ3']), /Incomplete account data/);
});
