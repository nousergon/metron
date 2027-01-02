import assert from 'node:assert/strict';
import { test } from 'node:test';
import { choose } from '../src/core/choice.ts';
import { sample } from '../src/data/sample.ts';
import { calculate } from '../src/features/accounts/calculate.ts';
import { calculate as calculateHoldings } from '../src/features/holdings/calculate.ts';
import { same } from './same.ts';

function data(names = Object.keys(sample.portfolio.taxTypes)) {
  const { holdings, portfolio, history } = choose(sample.portfolio, names);
  return structuredClone({ ...sample, holdings, portfolio, history });
}

test('an account or the total has another figure than on the holdings page', () => {
  const input = data();
  const { accounts, total } = calculate(input);
  const expected = calculateHoldings(input);
  assert.equal(accounts.length, 3);
  for (const [i, row] of accounts.entries()) {
    const section = expected.sections[i];
    assert.ok(section);
    const { heading, rows } = section;
    assert.deepEqual(
      [row.name, row.note, row.together, row.dayChange, row.cash],
      [heading.name, heading.note, heading.value, heading.dayChange, rows.at(-1)?.value],
    );
    const alone = calculateHoldings(data([row.name]));
    assert.deepEqual(row.value, alone.total?.holdings);
    assert.deepEqual(
      [row.year, row.twelveMonths],
      alone.returns.slice(1).map(({ value }) => value),
    );
  }
  assert.deepEqual(
    [total?.value, total?.cash, total?.together, total?.dayChange],
    [expected.total?.holdings, expected.total?.cash, expected.total?.value, expected.total?.dayChange],
  );
  assert.deepEqual(
    [total?.year, total?.twelveMonths],
    expected.returns.slice(1).map(({ value }) => value),
  );
});

test('the accounts do not add up to the total', () => {
  const { accounts, total } = calculate(data());
  for (const key of ['value', 'cash', 'together'] as const) {
    const sum = accounts.reduce((sum, row) => {
      const value = row[key];
      assert.ok(typeof value === 'number');
      return sum + value;
    }, 0);
    assert.ok(typeof total?.[key] === 'number');
    same(total[key], sum);
  }
});

test('unknown cash is left out of the total without saying whose, or counts as zero', () => {
  const input = data();
  const last = input.history.recorded.ZQ2?.at(-1);
  assert.ok(last);
  last.cash = null;
  const { accounts, total } = calculate(input);
  const [first, second, third] = accounts;
  assert.deepEqual(second?.together, { value: null, reason: 'Cash unavailable for the last evening.' });
  assert.equal(typeof second.value, 'number');
  assert.ok(typeof first?.together === 'number' && typeof third?.together === 'number');
  assert.ok(total && typeof total.together === 'object' && total.together.value !== null);
  same(total.together.value, first.together + third.together);
  assert.equal(total.together.reason, 'Omitted: ZQ2.');
});

test('an account without holdings is worth its cash only if a complete list said that it has none', () => {
  const input = data();
  const holdings = input.holdings.filter(({ account }) => account !== 'ZQ3');
  const [, , empty] = calculate({ ...input, holdings }).accounts;
  assert.equal(empty?.value, 0);
  assert.equal(empty.together, empty.cash);
  const { ZQ3: _, ...sharesAsOf } = input.freshness.sharesAsOf;
  const { accounts, total } = calculate({ ...input, holdings, freshness: { ...input.freshness, sharesAsOf } });
  assert.deepEqual(accounts[2]?.together, { value: null, reason: 'Shares unavailable.' });
  assert.ok(typeof total?.together === 'object');
  assert.equal(total.together.reason, 'Omitted: ZQ3.');
});

test('an account named constructor is worth nothing, though nobody knows what it holds', () => {
  const portfolio = {
    ...sample.portfolio,
    holdings: [],
    accounts: { constructor: [] },
    taxTypes: { constructor: null },
  };
  const choice = choose({ ...portfolio, transactions: [] }, []);
  const [account] = calculate({ ...sample, ...choice, freshness: { ...sample.freshness, sharesAsOf: {} } }).accounts;
  assert.deepEqual([account?.name, account?.value], ['constructor', { value: null, reason: 'Shares unavailable.' }]);
});

test('an unknown tax type is shown as one of the known ones', () => {
  const input = data();
  Object.assign(input.portfolio.taxTypes, { ZQ1: null });
  assert.deepEqual(
    calculate(input).accounts.map(({ tax }) => tax),
    ['Not known', 'Taxable', 'Tax-free'],
  );
});

test('last year is called this year until the first evening of the new one', () => {
  const input = data();
  assert.equal(input.market.now.slice(0, 4), '2030');
  assert.equal(calculate(input).yearTitle, '2029');
  input.market.now = '2029-12-31T20:00:00-05:00';
  assert.equal(calculate(input).yearTitle, 'This year');
});
