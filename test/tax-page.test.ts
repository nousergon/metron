import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { choose } from '../src/core/choice.ts';
import { readTransactions } from '../src/core/transactions.ts';
import { sample } from '../src/data/sample.ts';
import { calculate as firstPage } from '../src/features/holdings/calculate.ts';
import { features, findFeature } from '../src/features/list.ts';
import { calculate } from '../src/features/tax/calculate.ts';
import { same } from './same.ts';

const { market } = sample;
const restriction = findFeature(features, 'tax')?.accounts;

function taxable(...accounts: string[]) {
  const { history, holdings } = choose(sample.portfolio, accounts, restriction);
  return { market, history, holdings };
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
  const { history, holdings } = choose(sample.portfolio, []);
  assert.equal(calculate({ market, history, holdings }).years[0]?.dividends, 5);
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

function shown(transactions: readonly object[], query = {}, holdings: typeof sample.holdings = []) {
  const history = { ...sample.history, transactions: readTransactions(transactions) };
  return renderToStaticMarkup(createElement(Page, { market, history, holdings, query })).replaceAll(/<[^>]*>/g, ' ');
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

test('the lots are worth something else than the holdings on the first page, or the totals are not theirs', () => {
  const data = taxable();
  const { open, unmatched } = calculate(data);
  // The statement of the sample leaves out the arrival of one share.
  assert.deepEqual(unmatched, ['ZQB (ZQ1)']);
  const { sections } = firstPage({ ...sample, ...data });
  for (const { account, symbol, quantity } of data.holdings) {
    const own = open.lots.filter((one) => one.account === account && one.symbol === symbol);
    const shown = sections
      .find(({ heading }) => heading.name === account)
      ?.rows.find((row) => row.name === symbol)?.value;
    const value = own.reduce((sum, one) => sum + (one.value ?? Number.NaN), 0);
    if (symbol !== 'ZQB') assert.equal(value.toFixed(2), Number(shown).toFixed(2));
    const shares = own.reduce((sum, one) => sum + one.quantity, 0);
    assert.equal(quantity - shares, symbol === 'ZQB' ? 1 : 0);
    assert.ok(typeof shown === 'number' && Math.abs((value / shares) * quantity - shown) < 0.005, symbol);
  }
  const sum = (term?: string) =>
    open.lots.filter((one) => !term || one.term === term).reduce((total, one) => total + (one.gain ?? 0), 0);
  // One share arrived without its cost.
  assert.equal(open.leftOut, 1);
  const reason = 'Incomplete: lots are left out or missing.';
  same(open.gains.total, { value: sum(), reason });
  same(open.gains.longTerm, { value: sum('long'), reason });
  // To the cent, as the page shows them.
  const gains = open.lots.reduce((total, one) => total + Number(one.gain?.toFixed(2) ?? 0), 0);
  assert.equal(Number((open.gains.total as { value: number }).value).toFixed(2), gains.toFixed(2));
  const symbols = open.lots.map((one) => `${one.symbol} ${one.acquired ?? '9999'}`);
  assert.deepEqual(symbols, symbols.toSorted());
});

const abroad = { account: 'ZQ1', symbol: 'ZQC', currency: 'SEK', quantity: 1 };
const foreign = {
  market: { now: '2030-01-02T12:00:00-05:00', closes: { ZQC: { day: '2029-12-31', close: 60 } }, rates: { SEK: 0.2 } },
  history: {
    ...sample.history,
    transactions: readTransactions([{ ...abroad, kind: 'buy', date: '2029-02-01', price: 50 }]),
    ratesByDay: { SEK: { '2029-02-01': 0.1 } },
  },
  holdings: [{ ...abroad, cost: 50, kind: 'stock', name: undefined }],
};

test('a foreign lot has its cost at the rate of today, or its value at that of the purchase', () => {
  same(calculate(foreign).open, { lots: [{ cost: 5, value: 12, gain: 7, term: 'short' }], gains: { shortTerm: 7 } });
});

test('a purchase of today costs more because the market has another rate than the history', () => {
  const day = '2030-01-02';
  const transactions = readTransactions([{ ...abroad, kind: 'buy', date: day, price: 50 }]);
  const history = { ...foreign.history, transactions, ratesByDay: { SEK: { [day]: 0.1 } } };
  same(calculate({ ...foreign, history }).open.lots, [{ acquired: day, cost: 5, value: 12, gain: 7 }]);
});

test('a purchase in another currency changes the cost of an earlier one', () => {
  const dollars = { ...abroad, currency: 'USD', kind: 'buy', date: '2029-01-02', price: 50 };
  const transactions = [...readTransactions([dollars]), ...foreign.history.transactions];
  const holdings = foreign.holdings.map((one) => ({ ...one, quantity: 2 }));
  const { open } = calculate({ ...foreign, holdings, history: { ...foreign.history, transactions } });
  same(open.lots, [
    { acquired: '2029-01-02', cost: 50, value: 12, gain: 12 - 50 },
    { acquired: '2029-02-01', cost: 5, value: 12, gain: 7 },
  ]);
});

test('a value is shown without an exchange rate, or holdings without transactions have gains of zero', () => {
  const { open } = calculate({ ...foreign, market: { ...foreign.market, rates: { SEK: 0 } } });
  const reason = 'No open lot has a known gain. Incomplete: lots are left out or missing.';
  same(open, { leftOut: 1, lots: [{ cost: 5, value: null, gain: null }], gains: { total: { value: null, reason } } });
  for (const value of [null, 0]) {
    const holdings = value === null ? foreign.holdings : [];
    const { gains } = calculate({ ...foreign, holdings, history: { ...foreign.history, transactions: [] } }).open;
    for (const gain of Object.values(gains)) assert.equal(typeof gain === 'number' ? gain : gain?.value, value);
  }
});

test('two lots of one share are shown as one', () => {
  const twice = { kind: 'buy', account: 'ZQ1', symbol: 'ZQA', quantity: 1, price: 50 };
  const text = shown([
    { ...twice, date: '2029-01-02' },
    { ...twice, date: '2029-02-02' },
  ]);
  assert.match(text, /2029-01-02.*2029-02-02/);
  assert.match(text, /The lots are not the shares held.* ZQA \(ZQ1\)/);
});
