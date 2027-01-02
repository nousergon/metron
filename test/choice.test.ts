import assert from 'node:assert/strict';
import { test } from 'node:test';
import { choose } from '../src/core/choice.ts';
import { sample } from '../src/data/sample.ts';
import { calculate } from '../src/features/holdings/calculate.ts';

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
  assert.deepEqual(choice.history, { ...sample.history, recorded: sample.history.accounts });
});

test('a missing history cannot turn a known account choice into all other accounts', () => {
  const { ZQ3, ...accounts } = portfolio.accounts;
  assert.ok(ZQ3);
  assert.throws(() => choose({ ...portfolio, accounts }, ['ZQ3']), /Incomplete account data/);
});

function gaps(accounts: Partial<typeof portfolio.accounts>) {
  return { ...portfolio, accounts: { ...portfolio.accounts, ...accounts } as typeof portfolio.accounts };
}

test('unknown cash of one account becomes zero or an error in the history or the sum', () => {
  const [first, ...rest] = portfolio.accounts.ZQ1 ?? [];
  assert.ok(first);
  const accounts = { ...portfolio.accounts, ZQ1: [{ ...first, cash: null }, ...rest] };
  const choice = choose({ ...portfolio, accounts }, ['ZQ1', 'ZQ2']);
  assert.equal(choice.history.accounts.ZQ1?.[0]?.cash, null);
  assert.equal(choice.portfolio.observations[0]?.cash, null);
  assert.notEqual(choice.history.accounts.ZQ2?.[0]?.cash, null);
  assert.notEqual(choice.portfolio.observations[1]?.cash, null);
});

test('an evening that one account missed is summed without it or stops the page', () => {
  const { ZQ1, ZQ2 } = portfolio.accounts;
  const missed = ZQ2?.[3]?.day;
  assert.ok(ZQ1 && ZQ2 && missed);
  const input = gaps({ ZQ2: ZQ2.filter(({ day }) => day !== missed) });
  const choice = choose(input, ['ZQ1', 'ZQ2']);
  const days = ZQ1.map(({ day }) => day).filter((day) => day !== missed);
  for (const evenings of [choice.portfolio.observations, ...Object.values(choice.history.accounts)]) {
    assert.deepEqual(
      evenings.map(({ day }) => day),
      days,
    );
  }
  assert.equal(choice.laterStart, undefined);
  assert.equal(choose(input, ['ZQ1']).history.accounts.ZQ1?.length, ZQ1.length);
  const start = choose(gaps({ ZQ1: ZQ1.slice(0, 1).concat(ZQ1.slice(2)), ZQ2: ZQ2.slice(1) }), ['ZQ1', 'ZQ2']);
  assert.equal(start.laterStart, ZQ1[2]?.day, 'neither first evening is shared');
});

test('the cash of an evening that another account missed is hidden behind older cash', () => {
  const { ZQ1, ZQ2 } = portfolio.accounts;
  const last = ZQ1?.at(-1);
  assert.ok(ZQ1 && ZQ2 && last);
  const cashOf = (cash: Record<string, number> | null) => {
    const accounts = { ...portfolio.accounts, ZQ1: [...ZQ1.slice(0, -1), { ...last, cash }], ZQ2: ZQ2.slice(0, -1) };
    const { holdings, history } = choose({ ...portfolio, accounts }, ['ZQ1', 'ZQ2']);
    assert.equal(history.accounts.ZQ1?.length, ZQ1.length - 1);
    return calculate({ ...sample, holdings, history }).sections[0]?.rows.at(-1)?.value;
  };
  assert.equal(cashOf({ USD: 5 }), 5);
  const unknown = { value: null, reason: 'Cash unavailable for the last evening.' };
  assert.deepEqual(cashOf(null), unknown);
  assert.deepEqual(cashOf({ EUR: 5 }), unknown);
});

test('an evening of unknown value counts as zero in a sum, or hides its cash behind older cash', () => {
  const { ZQ1, ZQ2 } = portfolio.accounts;
  const last = ZQ1?.at(-1);
  assert.ok(ZQ1 && ZQ2 && last);
  for (const unknown of [{ holdings: null }, { shares: null }]) {
    const accounts = { ...portfolio.accounts, ZQ1: [...ZQ1.slice(0, -1), { ...last, ...unknown, cash: { USD: 5 } }] };
    const { portfolio: chosen, history } = choose({ ...portfolio, accounts }, ['ZQ1', 'ZQ2']);
    assert.equal(chosen.observations.length, ZQ1.length - 1);
    assert.equal(history.accounts.ZQ1?.length, ZQ1.length - 1);
    assert.equal(history.recorded.ZQ1?.at(-1)?.cash, 5);
    assert.equal(history.recorded.ZQ1?.at(-1)?.holdings, null);
  }
});

test('an account without evenings loses its holdings, or is left out of a sum that claims to be whole', () => {
  const choice = choose(gaps({ ZQ2: [] }), ['ZQ1', 'ZQ2']);
  assert.deepEqual(choice.holdings, sample.holdings);
  assert.deepEqual(choice.history.accounts.ZQ2, []);
  assert.deepEqual(choice.history.accounts.ZQ1, sample.history.accounts.ZQ1);
  assert.deepEqual(choice.portfolio.observations, []);
  assert.equal(choice.laterStart, undefined);
  assert.deepEqual(choose(gaps({ ZQ1: [], ZQ2: [] }), ['ZQ1', 'ZQ2']).holdings, sample.holdings);
});

test('an account of unknown tax type cannot be chosen, or reaches a page for taxable accounts', () => {
  const input = { ...portfolio, taxTypes: { ...portfolio.taxTypes, ZQ2: null } };
  assert.deepEqual(choose(input, ['ZQ2']).selected, ['ZQ2']);
  const taxable = choose(input, ['ZQ2'], 'taxable');
  assert.deepEqual(taxable.available, ['ZQ1']);
  assert.equal(taxable.excluded, 2);
});

test('a transaction reported late counts on its own day, or brings in an account that is not chosen', () => {
  const day = '2029-12-31';
  const counted = portfolio.transactions.map((one) => ({ ...one, date: day }));
  const choice = choose({ ...portfolio, counted }, ['ZQ1']);
  assert.ok(choice.history.transactions.length);
  assert.ok(choice.history.transactions.every((one) => one.date === day && one.account === 'ZQ1'));
  assert.deepEqual(choice.portfolio.transactions, choose(portfolio, ['ZQ1']).portfolio.transactions);
  assert.ok(!('counted' in choice.portfolio));
  const stranger = counted.map((one) => ({ ...one, account: 'ZQ4' }));
  assert.throws(() => choose({ ...portfolio, counted: stranger }, ['ZQ1']), /Incomplete account data/);
});
