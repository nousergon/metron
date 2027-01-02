import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { choose } from '../src/core/choice.ts';
import { sample } from '../src/data/sample.ts';
import adds from '../src/features/accounts/adds.ts';
import { calculate } from '../src/features/accounts/calculate.ts';
import { calculate as holding } from '../src/features/holding/calculate.ts';
import { calculate as calculateHoldings } from '../src/features/holdings/calculate.ts';
import { amount } from '../src/parts/figures.ts';
import { same } from './same.ts';

// Next loads JSX and CSS in production; bundle the pages for Node as in holdings.test.ts.
const bundle = buildSync({
  stdin: {
    contents: `
      export { default as Holdings } from './src/features/holdings/page.tsx';
      export { default as Accounts } from './src/features/accounts/page.tsx';
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  packages: 'external',
  platform: 'node',
  jsx: 'automatic',
  loader: { '.css': 'empty' },
  write: false,
}).outputFiles[0]?.text;
assert.ok(bundle);
const load = createRequire(import.meta.url);
const module = { exports: {} };
new Function('module', 'require', bundle)(module, (name: string) =>
  name === 'next/navigation' ? { useRouter: () => ({}) } : load(name),
);
const { Holdings, Accounts } = module.exports as {
  Holdings: typeof import('../src/features/holdings/page.tsx').default;
  Accounts: typeof import('../src/features/accounts/page.tsx').default;
};

function data(names = Object.keys(sample.portfolio.taxTypes)) {
  const { holdings, portfolio, history } = choose(sample.portfolio, names);
  return structuredClone({ ...sample, holdings, portfolio, history });
}

test('View opens the wrong accounts, is missing from phone details or appears on the total', () => {
  const input = data();
  const html = renderToStaticMarkup(createElement(Accounts, { ...input, query: {} }));
  const link = '<a aria-label="View ZQ1" href="/?accounts=ZQ1">View ';
  const [row, panel] = html.split('>ZQ1</summary></details>')[1]?.split('</tr>') ?? [];
  assert.ok(row?.startsWith(`<span class="wide-only">${link}`));
  assert.ok(panel?.includes('class="phone-only row-more"') && panel.includes(link));
  assert.deepEqual(
    Array.from(html.matchAll(/aria-label="View ([^"]+)"/g), (match) => match[1]),
    ['ZQ1', 'ZQ1', 'ZQ2', 'ZQ2', 'ZQ3', 'ZQ3'],
  );
  assert.doesNotMatch(html, /Taxed/);
  assert.match(html, />Holdings<.*>Cost<.*>Gain</);
  assert.equal(html.split('*</summary>Omitted: ZQ1: ZQB, ZQ2: ZQD.').length - 1, 8);
  const total = html.split('<tfoot>')[1];
  assert.ok(total && !total.includes('aria-label="View '));

  const query = { portfolio: 'ZQP', accounts: 'ZQ2' };
  const selected = renderToStaticMarkup(createElement(Accounts, { ...input, query }));
  assert.match(selected, /aria-label="View ZQ1" href="\/\?portfolio=ZQP&amp;accounts=ZQ1"/);
});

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
      [row.name, row.note, row.together, row.dayChange, row.cost, row.gain, row.cash],
      [heading.name, heading.note, heading.value, heading.dayChange, heading.cost, heading.gain, rows.at(-1)?.value],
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

test('tax sections lose a holding, hide missing costs or combine returns incorrectly', () => {
  const input = data();
  const { sections, total } = calculate(input);
  assert.deepEqual(
    sections.map(({ heading }) => heading.name),
    ['Taxable', 'Tax-free'],
  );
  for (const key of ['value', 'cash', 'together', 'cost', 'gain'] as const) {
    const sum = sections.reduce((sum, { heading }) => {
      const value = amount(heading[key]);
      assert.ok(value !== null);
      return sum + value;
    }, 0);
    same(amount(total?.[key]), sum);
  }
  for (const { heading, rows } of sections) {
    const expected = calculateHoldings(data(rows.map(({ name }) => name)));
    assert.deepEqual([heading.cost, heading.gain], [expected.total.cost, expected.total.gain]);
    assert.deepEqual(
      [heading.year, heading.twelveMonths],
      expected.returns.slice(1).map(({ account }) => account),
    );
  }
  assert.deepEqual(
    adds(input).filter(({ name }) => name === 'kind'),
    sections.map(({ heading, rows }) => ({
      name: 'kind',
      total: heading.together,
      parts: rows.map(({ together }) => together),
    })),
  );
});

test('unknown cash is left out of the total without saying whose, or counts as zero', () => {
  const input = data();
  const last = input.history.recorded.ZQ2?.at(-1);
  assert.ok(last);
  last.cash = null;
  const { accounts, total } = calculate(input);
  const [first, second, third] = accounts;
  assert.deepEqual(second?.together, { value: null, reason: 'Cash unavailable for the last evening.' });
  assert.ok(typeof second.value === 'number');
  assert.ok(typeof first?.together === 'number' && typeof third?.together === 'number');
  assert.ok(total && typeof total.together === 'object' && total.together.value !== null);
  same(total.together.value, first.together + second.value + third.together);
  assert.equal(total.together.reason, 'Omitted: ZQ2: Cash.');
});

test('the total is another one than on the holdings page when an account has no cash or no prices', () => {
  const noCash = data();
  Object.assign(noCash.history.recorded.ZQ2?.at(-1) ?? {}, { cash: null });
  const noPrices = data();
  noPrices.holdings = noPrices.holdings.map(({ brokerValue, ...one }) =>
    one.account === 'ZQ2'
      ? { ...one, symbol: 'ZQNONE' }
      : { ...one, ...(brokerValue !== undefined && { brokerValue }) },
  );
  for (const input of [noCash, noPrices]) {
    // With another account of unknown shares beside it.
    const holdings = input.holdings.filter(({ account }) => account !== 'ZQ3');
    const { ZQ3: _, ...sharesAsOf } = input.freshness.sharesAsOf;
    for (const some of [input, { ...input, holdings, freshness: { ...input.freshness, sharesAsOf } }]) {
      const { total, accounts } = calculate(some);
      assert.ok(typeof total?.together === 'object' && typeof accounts[1]?.together === 'object');
      assert.equal(accounts[1].together.value, null);
      for (const mode of ['account', 'symbol', 'kind'] as const) {
        const expected = calculateHoldings(some, mode).total?.value;
        assert.ok(typeof expected === 'object' && expected.value !== null);
        assert.equal(total.together.value, expected.value);
      }
    }
  }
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

test('a missing share list hides the known zero holdings of another account', () => {
  const input = data(['ZQ1', 'ZQ2']);
  const { ZQ2: _, ...sharesAsOf } = input.freshness.sharesAsOf;
  const { sections, total } = calculate({ ...input, holdings: [], freshness: { ...input.freshness, sharesAsOf } });
  for (const row of [sections[0]?.heading, total]) {
    assert.deepEqual(row?.value, { value: 0, reason: 'Omitted: ZQ2.' });
  }
});

test('an account of unknown shares counts as empty on the holdings page or the page of a holding', () => {
  const input = data();
  const holdings = input.holdings.filter(({ account }) => account !== 'ZQ2');
  const { ZQ2: _, ...sharesAsOf } = input.freshness.sharesAsOf;
  const some = { ...input, holdings, freshness: { ...input.freshness, sharesAsOf } };
  const without = { ...data(['ZQ1', 'ZQ3']), holdings };
  for (const mode of ['account', 'symbol', 'kind'] as const) {
    const { unknown, ...result } = calculateHoldings(some, mode);
    assert.deepEqual(unknown, ['ZQ2']);
    const known = calculateHoldings(without, mode);
    // Nobody can say which share of everything the known holdings are.
    assert.equal(typeof known.total?.weight, 'number');
    assert.ok(typeof result.total?.weight === 'object' && result.total.weight.value === null);
    const sums = ({ total, sections, movers }: Omit<typeof known, 'unknown'>) =>
      JSON.parse(
        JSON.stringify({ total, sections, movers }, (key, value) => {
          if (key === 'weight' || key === 'note') return undefined;
          // Only the total has other reasons: it says whom it leaves out.
          return value !== null && typeof value === 'object' && 'reason' in value ? value.value : value;
        }),
      );
    assert.deepEqual(sums(result), sums(known));
  }
  const { sections, total: accountTotal } = calculate(some);
  const taxable = sections[0]?.heading;
  const expected = calculateHoldings({
    ...data(['ZQ1']),
    holdings: holdings.filter(({ account }) => account === 'ZQ1'),
  });
  for (const key of ['cash', 'cost', 'gain', 'dayChange'] as const) {
    const sum = taxable?.[key];
    assert.ok(typeof sum === 'object');
    assert.match(sum.reason, /ZQ2\.$/);
    same(sum.value, amount(expected.total[key]));
  }
  const counted = accountTotal?.together;
  assert.ok(typeof counted === 'object');
  assert.match(counted.reason, /^Omitted: .*ZQ2\.$/);
  assert.deepEqual(calculateHoldings(some).total.value, counted);
  const { total } = calculateHoldings(some);
  for (const sum of [total.shares, total.cost, total.gain, total.dayChange]) {
    assert.ok(sum && typeof sum === 'object');
    assert.match(sum.reason, /^Omitted: .*ZQ2\.$/);
  }
  const held = holding(some, { symbol: 'ZQA' })?.position?.weight;
  assert.ok(typeof held === 'object' && held.value === null);

  const alone = { ...some, holdings: [], history: data(['ZQ2']).history };
  const { total: nothing, unknown } = calculateHoldings(alone);
  assert.deepEqual([unknown, nothing.value], [['ZQ2'], { value: null, reason: 'No usable value sum. Omitted: ZQ2.' }]);
  const html = renderToStaticMarkup(createElement(Holdings, { ...alone, query: {} }));
  assert.match(html, /Nobody knows yet what ZQ2 holds/);
  assert.doesNotMatch(html, /No holdings/);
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
  Object.assign(input.portfolio.taxTypes, { ZQ1: null, ZQ2: 'deferred' });
  assert.deepEqual(
    calculate(input).sections.map(({ heading, rows }) => [heading.name, ...rows.map(({ name }) => name)]),
    [
      ['Tax-deferred', 'ZQ2'],
      ['Tax-free', 'ZQ3'],
      ['Not known', 'ZQ1'],
    ],
  );
});

test('last year is called this year until the first evening of the new one', () => {
  const input = data();
  assert.equal(input.market.now.slice(0, 4), '2030');
  assert.equal(calculate(input).yearTitle, '2029');
  input.market.now = '2029-12-31T20:00:00-05:00';
  assert.equal(calculate(input).yearTitle, 'This year');
});
