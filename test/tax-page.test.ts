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
import { calculate, transactionPage } from '../src/features/tax/calculate.ts';
import { same } from './same.ts';

const { market } = sample;
const restriction = findFeature(features, 'tax')?.accounts;

function taxable(...accounts: string[]) {
  return { market, portfolio: choose(sample.portfolio, accounts, restriction).portfolio };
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
  const { portfolio } = choose(sample.portfolio, []);
  assert.equal(calculate({ market, portfolio }).years[0]?.dividends, 5);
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
  const portfolio = { ...taxable().portfolio, transactions: readTransactions(transactions) };
  return renderToStaticMarkup(createElement(Page, { market, portfolio, query })).replaceAll(/<[^>]*>/g, ' ');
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

test('a transaction is on no page or on two, or a page that does not exist is empty', () => {
  const { transactions } = calculate(taxable());
  const { pages, rows } = transactionPage(transactions, undefined);
  assert.ok(pages > 1);
  assert.equal(rows[0], transactions.at(-1));
  const all = Array.from({ length: pages }, (_, i) => transactionPage(transactions, String(i + 1)).rows).flat();
  assert.deepEqual(all, transactions.toReversed());
  const taxableOnes = sample.history.transactions.filter((one) => one.account !== 'ZQ3');
  assert.deepEqual(all.toReversed(), taxableOnes);
  const last = transactionPage(transactions, String(pages));
  for (const bad of [String(pages + 1), '0', '-1', '1.5', 'ZQ', ['1', '2']]) {
    assert.deepEqual(transactionPage(transactions, bad), last);
  }
});

test('a transaction lacks its amount or has another currency, or its links lose the chosen accounts', () => {
  const trade = { account: 'ZQ1', symbol: 'ZQA', date: '2029-02-01' };
  const kinds = [
    { ...trade, kind: 'buy', quantity: 2, price: 20, fees: 1, currency: 'SEK' },
    { ...trade, kind: 'sell', quantity: 2, price: 20.125, fees: 1 },
    { ...trade, kind: 'reinvest', quantity: 2, amount: 30 },
    { ...trade, kind: 'split', ratio: 2 },
    { ...trade, kind: 'transfer-in', quantity: 3 },
    { account: 'ZQ1', date: trade.date, kind: 'exchange', amount: 90, currency: 'SEK', toAmount: 9, toCurrency: 'USD' },
    ...Array(50).fill({ account: 'ZQ1', date: '2029-01-02', kind: 'deposit', amount: 60 }),
  ];
  const portfolio = { ...taxable().portfolio, transactions: readTransactions(kinds) };
  const query = { accounts: ['ZQ1', 'ZQ2'] };
  const html = renderToStaticMarkup(createElement(Page, { market, portfolio, query }));
  const part = html.slice(html.indexOf('>Transactions<'));
  const cells = [...part.matchAll(/<tr><th scope="row">.*?<\/tr>/g)].map(([row]) =>
    [...row.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(([, cell]) => cell?.replace(/<[^>]+>/g, ' ').trim()),
  );
  assert.deepEqual(cells.slice(0, 6), [
    ['Exchange', '', 'ZQ1', '', '', '90.00 SEK', '', '$9.00'],
    ['Transfer in', 'ZQA', 'ZQ1', '3', '', '', '', ''],
    ['Split', 'ZQA', 'ZQ1', '', '', '', '', ''],
    ['Reinvest', 'ZQA', 'ZQ1', '2', '', '$30.00', '', ''],
    ['Sell', 'ZQA', 'ZQ1', '2', '$20.125', '$39.25', '$1.00', ''],
    ['Buy', 'ZQA', 'ZQ1', '2', '20.00 SEK', '41.00 SEK', '1.00 SEK', ''],
  ]);
  assert.match(part, /href="\?accounts=ZQ1&amp;accounts=ZQ2&amp;page=2#transactions">Older/);
  assert.doesNotMatch(part, />Newer/);
});

test('money from a retirement account is missing in the income, or anything else of that account is there', () => {
  const withdrawal = { account: 'ZQ3', kind: 'withdrawal', amount: 50 } as const;
  const more = [
    { ...withdrawal, date: '2029-08-01', currency: 'SEK' },
    { ...withdrawal, date: '2029-08-02', currency: 'EUR' },
    { ...withdrawal, date: '2030-02-01', currency: 'USD' },
    { ...withdrawal, account: 'ZQ1', date: '2029-08-03', currency: 'USD' },
  ];
  const transactions = [...sample.portfolio.transactions, ...more];
  const page = (taxType: 'deferred' | 'free', accounts: string[] = []) => {
    const taxTypes = { ...sample.portfolio.taxTypes, ZQ3: taxType };
    return calculate({
      market,
      portfolio: choose({ ...sample.portfolio, taxTypes, transactions }, accounts, restriction).portfolio,
    });
  };
  const free = page('free');
  const deferred = page('deferred');
  const [year, ...older] = free.years;
  // 100 in dollars, and 50 kronor at 0.1. The one in euros has no rate.
  same(deferred.years, [{ ...year, distributions: 105, total: (year?.total ?? Number.NaN) + 105 }, ...older]);
  assert.equal(year?.distributions, 0);
  assert.equal(deferred.leftOut, free.leftOut + 1);
  assert.equal(page('deferred', ['ZQ2']).years[0]?.distributions, 105);
  assert.deepEqual(deferred, { ...free, years: deferred.years, leftOut: deferred.leftOut });
  assert.ok(!free.transactions.some(({ account }) => account === 'ZQ3'));
});

test('a transaction that was reported late is income of the day on which it counts for returns', () => {
  const sale = { ...own, symbol: 'ZQA', price: 50 };
  const transactions = readTransactions([
    { ...sale, kind: 'buy', date: '2028-12-01' },
    { ...sale, kind: 'sell', date: '2028-12-29', price: 60 },
  ]);
  const counted = transactions.map((one) => ({ ...one, date: one.kind === 'sell' ? '2029-01-02' : one.date }));
  const { portfolio } = choose({ ...sample.portfolio, transactions, counted }, [], restriction);
  same(calculate({ market, portfolio }).years, [{ year: 2028, shortTerm: 10 }]);
});
