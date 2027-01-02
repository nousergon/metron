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
import { transactionPage } from '../src/features/transactions/calculate.ts';

const { market } = sample;
const bundle = buildSync({
  entryPoints: ['src/features/transactions/page.tsx'],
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
const { default: Page } = module.exports as typeof import('../src/features/transactions/page.tsx');

test('the list excludes retirement accounts or includes accounts outside the selection', () => {
  const feature = findFeature(features, 'transactions');
  assert.ok(feature);
  const { accounts: restriction } = feature;
  function shown(accounts: string[]) {
    const { portfolio } = choose(sample.portfolio, accounts, restriction);
    return renderToStaticMarkup(createElement(Page, { market, portfolio, query: { accounts } }));
  }
  assert.match(shown([]), />ZQ3</);
  const selected = shown(['ZQ1']);
  assert.match(selected, />ZQ1</);
  assert.doesNotMatch(selected, />ZQ[23]</);
});

test('the list includes tomorrow in New York or leaves an empty page unexplained', () => {
  const now = '2030-01-03T01:00:00Z';
  function shown(dates: string[]) {
    const transactions = readTransactions(dates.map((date) => ({ account: 'ZQ1', date, kind: 'deposit', amount: 5 })));
    const portfolio = { ...sample.portfolio, transactions };
    return renderToStaticMarkup(createElement(Page, { market: { ...market, now }, portfolio, query: {} }));
  }
  assert.match(shown(['2030-01-02']), /2030-01-02/);
  assert.match(shown(['2030-01-03']), /No transactions\./);
});

test('a transaction is on no page or on two, or a page that does not exist is empty', () => {
  const { transactions } = sample.portfolio;
  const { pages, rows } = transactionPage(transactions, undefined);
  assert.ok(pages > 1);
  assert.equal(rows[0], transactions.at(-1));
  const all = Array.from({ length: pages }, (_, i) => transactionPage(transactions, String(i + 1)).rows).flat();
  assert.deepEqual(all, transactions.toReversed());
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
    { ...trade, kind: 'transfer-out', quantity: 1 },
    { ...trade, kind: 'transfer-out', quantity: 1, marketValue: 20 },
    { account: 'ZQ1', date: trade.date, kind: 'exchange', amount: 90, currency: 'SEK', toAmount: 9, toCurrency: 'USD' },
    ...Array(50).fill({ account: 'ZQ1', date: '2029-01-02', kind: 'deposit', amount: 60 }),
  ];
  const portfolio = { ...sample.portfolio, transactions: readTransactions(kinds) };
  const query = { accounts: ['ZQ1', 'ZQ2'] };
  const html = renderToStaticMarkup(createElement(Page, { market, portfolio, query }));
  const cells = [...html.matchAll(/<tr><th scope="row">.*?<\/tr>/g)].map(([row]) =>
    [...row.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(([, cell]) => cell?.replace(/<[^>]+>/g, ' ').trim()),
  );
  const unknown = '—  The broker gave no value for this transfer.';
  assert.deepEqual(cells.slice(0, 8), [
    ['Exchange', '', 'ZQ1', '', '', '90.00 SEK', '', '$9.00'],
    ['Transfer out', 'ZQA', 'ZQ1', '1', '', '$20.00', '', ''],
    ['Transfer out', 'ZQA', 'ZQ1', '1', '', unknown, '', ''],
    ['Transfer in', 'ZQA', 'ZQ1', '3', '', unknown, '', ''],
    ['Split', 'ZQA', 'ZQ1', '', '', '', '', ''],
    ['Reinvest', 'ZQA', 'ZQ1', '2', '', '$30.00', '', ''],
    ['Sell', 'ZQA', 'ZQ1', '2', '$20.125', '$39.25', '$1.00', ''],
    ['Buy', 'ZQA', 'ZQ1', '2', '20.00 SEK', '41.00 SEK', '1.00 SEK', ''],
  ]);
  assert.match(html, /href="\?accounts=ZQ1&amp;accounts=ZQ2&amp;page=2#transactions">Older/);
  assert.doesNotMatch(html, />Newer/);
});
