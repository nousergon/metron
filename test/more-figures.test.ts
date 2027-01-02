import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { choose } from '../src/core/choice.ts';
import { ownLots, sample } from '../src/data/sample.ts';
import { features } from '../src/features/list.ts';
import { calculate } from '../src/features/performance/calculate.ts';
import { calculate as tax } from '../src/features/tax/calculate.ts';
import income from '../src/features/tax/named.ts';
import { figures } from '../src/jobs/figures.ts';

const { outputFiles } = buildSync({
  entryPoints: ['src/features/performance/page.tsx'],
  bundle: true,
  packages: 'external',
  platform: 'node',
  jsx: 'automatic',
  loader: { '.css': 'empty' },
  write: false,
});
const module = { exports: {} };
new Function('module', 'require', outputFiles[0]?.text ?? '')(module, createRequire(import.meta.url));
const { default: Page } = module.exports as typeof import('../src/features/performance/page.tsx');

async function found(name: string) {
  const all = await figures(
    features.filter((one) => one.name === name),
    'ZQMAIN',
    sample,
  );
  const lines = new Map(all.map((one) => [[one.account, one.name, one.subject].join(' ').trim(), one]));
  return { lines, take: (key: string) => take(lines, key) };
}

function take<T>(lines: Map<string, T>, key: string) {
  const line = lines.get(key);
  assert.ok(line, key);
  lines.delete(key);
  return line;
}

test('a figure of the performance page has another value, span, account or reason under its name', async () => {
  const { lines, take } = await found('performance');
  let known = 0;
  let unknown = 0;
  for (const account of [null, ...Object.keys(sample.portfolio.accounts)]) {
    const { holdings, history, portfolio } = choose(sample.portfolio, account === null ? [] : [account]);
    const data = { ...sample, holdings, history, portfolio };
    const all = account ?? 'all';
    for (const [span, ending] of [
      ['month', 'month'],
      ['year', 'year'],
      ['twelveMonths', 'twelve-months'],
      ['everything', 'everything'],
    ] as const) {
      const { result, risk, years } = calculate(data, span);
      const page = renderToStaticMarkup(createElement(Page, { ...data, query: { span } }));
      const expected: [string, number | null | undefined][] = [
        [`return.money-weighted.${ending}`, result?.moneyWeighted],
        [`volatility.${ending}`, risk?.volatility],
        [`worst-fall.${ending}`, risk?.worstFall],
        [`sharpe.${ending}`, risk?.sharpe],
        [`sortino.${ending}`, risk?.sortino],
        [`worst-tail.${ending}`, risk?.worstTail],
        [`sharpe-probability.${ending}`, risk?.sharpeProbability],
      ];
      if (span === 'year') {
        for (const { year, gain, afterCosts } of years) {
          expected.push([`gain.year ${year}`, gain], [`return.year-of ${year}`, afterCosts]);
        }
      }
      for (const [name, value] of expected) {
        const line = take(`${all} ${name}`);
        assert.equal(line.value, value ?? null, `${all} ${name}`);
        if (line.value !== null) known++;
        else {
          unknown++;
          assert.ok(line.reason && page.includes(line.reason), `${all} ${name}`);
        }
      }
    }
  }
  assert.ok(known > 50 && unknown > 0);
  assert.deepEqual([...lines.keys()], []);
});

test('income of a year is under another name, or an account that is not taxable has some', async () => {
  const { lines, take } = await found('tax');
  const taxable = Object.entries(sample.portfolio.taxTypes).flatMap(([name, type]) => (type === 'taxable' ? name : []));
  for (const account of [null, ...taxable]) {
    const { portfolio } = choose(sample.portfolio, account === null ? [] : [account], 'taxable');
    const { years, leftOut, open } = tax({ ...sample, portfolio });
    assert.ok(years.length > 0);
    assert.deepEqual(
      ['short-term', 'long-term', 'losses'].map((name) => take(`${account ?? 'all'} tax.${name}`).value),
      [open.shortTerm, open.longTerm, open.losses],
    );
    assert.equal(take(`${account ?? 'all'} income.left-out`).value, leftOut);
    for (const row of years) {
      const of = (name: string) => take(`${account ?? 'all'} income.${name} ${row.year}`).value;
      assert.deepEqual(
        [of('short-term'), of('long-term'), of('dividends'), of('interest'), of('distributions'), of('total')],
        [row.shortTerm, row.longTerm, row.dividends, row.interest, row.distributions, row.total],
      );
    }
  }
  assert.deepEqual([...lines.keys()], []);
});

test('a year whose only sale has no known cost disappears without a word', () => {
  const sale = { account: 'ZQ1', kind: 'sell', date: '2029-02-01', symbol: 'ZQA', quantity: 1, price: 50 } as const;
  const transactions = [{ ...sale, currency: 'USD' }];
  const lots = ownLots(['ZQ1'], transactions);
  const { portfolio } = choose({ ...sample.portfolio, transactions, lots }, [], 'taxable');
  const unknown = { subject: null, value: null, reason: 'No open gains could be calculated.' };
  assert.deepEqual(income({ ...sample, portfolio }), [
    { name: 'tax.short-term', ...unknown },
    { name: 'tax.long-term', ...unknown },
    { name: 'tax.losses', ...unknown },
    { name: 'income.left-out', subject: null, value: 1 },
  ]);
});
