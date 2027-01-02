import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { choose } from '../src/core/choice.ts';
import { readTransactions } from '../src/core/transactions.ts';
import { sample } from '../src/data/sample.ts';
import { features, findFeature } from '../src/features/list.ts';
import { calculate } from '../src/features/tax/calculate.ts';
import { same } from './same.ts';

const { market } = sample;
const restriction = findFeature(features, 'tax')?.accounts;

function taxable(...accounts: string[]) {
  return { market, history: choose(sample.portfolio, accounts, restriction).history };
}

const years = (...accounts: string[]) => calculate(taxable(...accounts)).years;

test('the gain of a sale is in the wrong year or term, or is that of another lot', () => {
  // Sold for 60 in June 2028, bought for 50 in January. Sold for 60 in March 2029, bought for 50 in February 2028.
  same(years('ZQ1'), [
    { year: 2029, shortTerm: 0, longTerm: 60 - 50, total: 10 },
    { year: 2028, shortTerm: 60 - 50, longTerm: 0, total: 10 },
  ]);
  // Sold for 70 in September 2028, bought for 80 in January.
  same(years('ZQ2'), [{ year: 2028, shortTerm: 70 - 80, longTerm: 0, total: -10 }]);
  same(years(), [
    { year: 2029, shortTerm: 0, longTerm: 10, total: 10 },
    { year: 2028, shortTerm: 10 - 10, longTerm: 0, total: 0 },
  ]);
});

test('the dividend of an account that is not taxable counts as income', () => {
  const { history } = choose(sample.portfolio, []);
  assert.equal(calculate({ market, history }).years[0]?.dividends, 5);
  for (const rows of [years(), years('ZQ3'), years('ZQ1', 'ZQ3')]) {
    assert.ok(rows.length);
    for (const one of rows) assert.equal(one.dividends, 0);
  }
});

const bundle = buildSync({
  entryPoints: ['src/features/tax/page.tsx'],
  bundle: true,
  packages: 'external',
  platform: 'node',
  jsx: 'automatic',
  loader: { '.css': 'empty' },
  write: false,
}).outputFiles[0]?.text;
assert.ok(bundle);
const module = { exports: {} };
new Function('module', 'require', bundle)(module, createRequire(import.meta.url));
const { default: Page } = module.exports as typeof import('../src/features/tax/page.tsx');

function shown(transactions: readonly object[], query = {}) {
  const history = { ...sample.history, transactions: readTransactions(transactions) };
  return renderToStaticMarkup(createElement(Page, { market, history, query })).replaceAll(/<[^>]*>/g, ' ');
}

const own = { account: 'ZQ1', quantity: 1 };

test('a sale that no purchase explains disappears without a word', () => {
  const text = shown([
    { ...own, kind: 'transfer-in', date: '2029-01-02', symbol: 'ZQA' },
    { ...own, kind: 'sell', date: '2029-02-01', symbol: 'ZQA', price: 50 },
    { ...own, kind: 'sell', date: '2029-03-01', symbol: 'ZQB', price: 50 },
    { account: 'ZQ1', kind: 'interest', date: '2029-03-02', amount: 5 },
  ]);
  assert.match(text, /Left out because .* unknown: 2 sales or payments/);
  assert.match(text, /\$5\.00/);
});

test('the current year looks finished, or an entry dated after today counts', () => {
  const interest = { account: 'ZQ1', kind: 'interest', amount: 5 };
  const dates = ['2029-12-31', '2030-01-02', '2030-01-03', '2031-01-02'];
  const transactions = dates.map((date) => ({ ...interest, date }));
  const text = shown(transactions);
  assert.match(text, /2030 so far/);
  assert.doesNotMatch(text, /2029 so far|\$10\.00|2031|Left out/);
  // The newest year stays first, whatever another table of the page is sorted by.
  assert.equal(shown(transactions, { sort: 'year', direction: 'asc' }), text);
});

test('a portfolio without transactions looks like one without income', () => {
  assert.match(shown([]), /No transactions\./);
  assert.match(
    shown([{ account: 'ZQ1', kind: 'deposit', date: '2029-01-02', amount: 50 }]),
    /No income in the recorded transactions\./,
  );
});

test('the sold lots of a year do not add up to its figures, or the oldest sale comes first', () => {
  for (const accounts of [[], ['ZQ1'], ['ZQ2']]) {
    const { years, sold } = calculate(taxable(...accounts));
    assert.deepEqual(
      sold.map(({ year }) => Number(year)),
      years.map(({ year }) => year),
    );
    for (const [i, { rows, unknown }] of sold.entries()) {
      const gain = (term: string) =>
        rows.filter((lot) => lot.term === term).reduce((sum, lot) => sum + (lot.gain ?? Number.NaN), 0);
      same([gain('short'), gain('long'), unknown], [years[i]?.shortTerm, years[i]?.longTerm, 0]);
      const days = rows.map((lot) => lot.closed);
      assert.deepEqual(days, days.toSorted().reverse());
    }
  }
});

test('a sale that no purchase explains is missing in its year', () => {
  const sale = { ...own, kind: 'sell', symbol: 'ZQA', price: 50, fees: 1 };
  const transactions = readTransactions([
    { ...sale, kind: 'buy', date: '2029-01-02' },
    { ...sale, date: '2029-02-01' },
    { ...sale, date: '2030-01-02' },
  ]);
  const { sold, leftOut } = calculate({ ...taxable(), history: { ...sample.history, transactions } });
  const row = { symbol: 'ZQA', proceeds: 49, cost: null, gain: null };
  same(sold, [
    { year: '2030', soFar: true, unknown: 1, rows: [row] },
    { year: '2029', soFar: false, unknown: 1, rows: [row] },
  ]);
  assert.equal(leftOut, 2);
});

test('the gains as shown do not add up to the year, or a fee is lost or counted twice', () => {
  const lot = { ...own, symbol: 'ZQA', price: 5 };
  const buy = { ...lot, kind: 'buy', date: '2029-01-02' };
  const sell = { ...lot, kind: 'sell', date: '2029-02-01' };
  const twice = { quantity: 2, fees: 0.01 };
  const sales = {
    'one fee for two lots sold': [buy, { ...buy, date: '2029-01-03' }, { ...sell, ...twice }],
    'one fee for two lots bought': [{ ...buy, ...twice }, sell, { ...sell, date: '2029-02-02' }],
    'no gain': [1, 2, 3].flatMap((i) => [
      { ...buy, symbol: `ZQ${i}`, quantity: 0.5, price: 10.01 },
      { ...sell, symbol: `ZQ${i}`, quantity: 0.5, price: 10.01 },
    ]),
  };
  const shownFor = Object.entries(sales).map(([name, list]) => {
    const { years, sold } = calculate({
      ...taxable(),
      history: { ...sample.history, transactions: readTransactions(list) },
    });
    const gains = sold[0]?.rows.map(({ gain, proceeds, cost }) => {
      assert.equal(((proceeds ?? 0) - (cost ?? 0)).toFixed(2), gain?.toFixed(2));
      return gain;
    });
    return [name, years[0]?.shortTerm, gains?.toSorted()];
  });
  assert.deepEqual(shownFor, [
    ['one fee for two lots sold', -0.01, [-0.01, 0]],
    ['one fee for two lots bought', -0.01, [-0.01, 0]],
    ['no gain', 0, [0, 0, 0]],
  ]);
});
