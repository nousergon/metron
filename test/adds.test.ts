import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { adds, type Sum } from '../src/core/adds.ts';
import { choose } from '../src/core/choice.ts';
import { sample } from '../src/data/sample.ts';
import { features } from '../src/features/list.ts';

test('a wrong sum is right, a right one is wrong, or one with an unknown part is either', () => {
  const sum = (total: number | null, ...parts: (number | null)[]) => adds({ name: 'one', total, parts });
  assert.equal(sum(50, 20, 30), 'right');
  assert.equal(sum(50.004, 20, 30), 'right');
  assert.equal(sum(50.01, 20, 30), 'wrong');
  assert.equal(sum(20, 20, null), 'unknown');
  assert.equal(sum(null, 20), 'unknown');
  assert.equal(sum(NaN, 20), 'unknown');
  assert.equal(sum(20), 'wrong');
  assert.equal(sum(95, 90, 10, -5), 'right');
  assert.equal(sum(30, 5, 20, 3, 2, 0), 'right');
});

test('the parts of a page are not its total, a page states none, or a part that is $1 off goes unseen', async () => {
  const names = Object.keys(sample.portfolio.accounts);
  for (const { name, accounts, adds: load } of features) {
    const file = new URL(`../src/features/${name}/adds.ts`, import.meta.url);
    assert.equal(!!load, existsSync(file), `${name} doesn't load its adds.ts`);
    if (!load) continue;
    const { default: sums } = await load();
    const stated: Sum[] = [];
    for (const account of [null, ...names]) {
      const choice = choose(sample.portfolio, account === null ? [] : [account], accounts);
      if (account !== null && !choice.selected.length) continue;
      const { holdings, portfolio, history } = choice;
      stated.push(...sums({ ...sample, holdings, portfolio, history }));
    }
    const results = stated.map(adds);
    assert.ok(results.includes('right'), `${name} states no sum that is right`);
    assert.ok(!results.includes('wrong'), `${name}: ${stated[results.indexOf('wrong')]?.name}`);
    for (const [i, one] of stated.entries()) {
      if (results[i] !== 'right') continue;
      const off = stated.with(i, { ...one, parts: one.parts.with(0, (one.parts[0] ?? 0) + 1) });
      assert.deepEqual(off.map(adds), results.with(i, 'wrong'));
    }
  }
});

test('a total is right although an account lacks its cash', async () => {
  const { portfolio } = sample;
  const accounts = {
    ...portfolio.accounts,
    ZQ1: (portfolio.accounts.ZQ1 ?? []).map((one) => ({ ...one, cash: null })),
  };
  const data = { ...sample, ...choose({ ...portfolio, accounts }, []) };
  for (const page of ['holdings', 'accounts']) {
    const sums = await features.find(({ name }) => name === page)?.adds?.();
    const kinds = page === 'accounts' ? ['unknown', 'right'] : [];
    assert.deepEqual(sums?.default(data).map(adds), ['unknown', 'right', 'right', ...kinds, 'unknown'], page);
  }
});

test('income that lacks a payment without an exchange rate adds up', async () => {
  const sums = await features.find(({ name }) => name === 'tax')?.adds?.();
  const payment = { account: 'ZQ1', kind: 'interest', amount: 10 } as const;
  const judge = (...currencies: ('USD' | 'SEK')[]) => {
    const transactions = currencies.map((currency) => ({ ...payment, currency, date: '2028-03-01' }));
    const portfolio = { ...sample.portfolio, transactions, ratesByDay: { SEK: {} }, deferredWithdrawals: [] };
    return sums?.default({ ...sample, portfolio }).map(adds);
  };
  assert.deepEqual(judge('USD'), ['right']);
  assert.deepEqual(judge('USD', 'SEK'), ['unknown']);
  assert.deepEqual(judge('SEK'), ['unknown']);
});
