import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { choose } from '../src/core/choice.ts';
import { readTransactions } from '../src/core/transactions.ts';
import { ownLots, sample } from '../src/data/sample.ts';
import { calculate as holdings } from '../src/features/holdings/calculate.ts';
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
  stdin: {
    contents: `export { default } from './src/features/tax/page.tsx';
export { Answer, answer } from './src/features/tax/if-sold.tsx';`,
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
const module = { exports: {} };
new Function('module', 'require', bundle)(module, createRequire(import.meta.url));
const {
  default: Page,
  Answer,
  answer,
} = module.exports as typeof import('../src/features/tax/page.tsx') & typeof import('../src/features/tax/if-sold.tsx');

/** The taxable accounts with only these transactions, and the lots that they make. */
function withOnly(rows: readonly object[]) {
  const { portfolio } = taxable();
  const transactions = readTransactions(rows);
  const today = transactions.filter(({ date }) => date <= '2030-01-02');
  const lots = ownLots(Object.keys(portfolio.accounts), today);
  const holdings = Object.values(lots)
    .flatMap(({ open }) => open)
    .map((lot) => ({ ...lot, cost: null }));
  return { ...portfolio, transactions, lots, holdings };
}

function shown(transactions: readonly object[], query = {}) {
  const portfolio = withOnly(transactions);
  return renderToStaticMarkup(createElement(Page, { market, portfolio, query })).replaceAll(/<[^>]*>/g, ' ');
}

const own = { account: 'ZQ1', quantity: 1 };

const buy = { ...own, symbol: 'ZQA', kind: 'buy', date: '2028-01-02', price: 30 };

function purchases(last: number, rows: readonly object[]) {
  return {
    market: { ...market, histories: {}, quotes: { ZQA: { day: '2030-01-02', last } } },
    portfolio: withOnly(rows),
  };
}

test('half cents are assigned to one lot or rounded before the gain is worked out', () => {
  const half = { ...buy, quantity: 0.5, price: 10.01 };
  const data = purchases(half.price, [half, half]);
  const lot = { cost: 5.005, value: 5.005, gain: 0 };
  same(calculate(data).open, { lots: [lot, lot], total: 0 });
  const html = renderToStaticMarkup(createElement(Page, { ...data, query: {} }));
  const table = html.slice(html.indexOf('>Open lots<'), html.indexOf('>Transactions<'));
  assert.equal(table.match(/<td class="wide-only"><span>\$5\.01<\/span><\/td>/g)?.length, 4);
  assert.match(table, /Each figure is rounded by itself, so the cents may not add up\./);
});

test('an open loss increases gains or goes to the wrong term', () => {
  const data = purchases(40, [
    { ...buy, quantity: 2 },
    { ...buy, date: '2029-12-01', price: 50 },
  ]);
  same(calculate(data).open, {
    lots: [{ gain: 20 }, { gain: -10 }],
    longTerm: 20,
    shortTerm: -10,
    total: 10,
    losses: -10,
  });
});

test('an open lot uses the currency of the holding or the same rate for both days', () => {
  const data = purchases(30, [{ ...buy, quantity: 3, price: 20, currency: 'SEK' }]);
  data.portfolio.ratesByDay = { SEK: { [buy.date]: 0.1, '2030-01-02': 0.2 } };
  same(calculate(data).open.lots, [{ cost: 6, value: 18, gain: 12 }]);
});

test('a sold or discarded purchase changes the currency of another lot bought that day', () => {
  const data = purchases(40, [
    { ...buy, currency: 'EUR' },
    buy,
    { ...buy, currency: 'EUR', quantity: 1e-10 },
    { ...buy, kind: 'sell', date: '2029-01-02' },
  ]);
  same(calculate(data).open.lots, [{ cost: 30, value: 40, gain: 10 }]);
});

test('open gains differ from the lots or priced lots with complete histories differ from holdings', () => {
  const data = { market, ...choose(sample.portfolio, [], restriction) };
  const { lots, total, withoutCost, withoutPrice } = calculate(data).open;
  assert.equal(withoutCost, 1);
  assert.equal(withoutPrice, 24);
  assert.ok(Math.abs(lots.reduce((sum, one) => sum + (one.gain ?? 0), 0) - total) < 1e-9);
  const rows = holdings(data, 'symbol').sections[0]?.rows;
  // ZQB lacks a transfer in the statement and ZQE has only a broker value.
  for (const symbol of ['ZQA', 'ZQC', 'ZQD']) {
    const held = lots.filter((one) => one.symbol === symbol);
    const value = rows?.find((row) => row.name === symbol)?.value;
    assert.ok(typeof value === 'number');
    assert.ok(Math.abs(held.reduce((sum, one) => sum + (one.value ?? Number.NaN), 0) - value) < 1e-9);
  }
});

const sell = { ...buy, kind: 'sell' };

test('the parts of a cent of a purchase that is sold in three are lost in its rows', () => {
  const { sold, years } = calculate(
    purchases(5, [
      { ...own, symbol: 'ZQA', kind: 'buy', date: '2028-01-02', quantity: 3, amount: 10 },
      { ...sell, date: '2028-02-01', price: 5 },
      { ...sell, date: '2028-02-02', price: 5 },
      { ...sell, date: '2028-02-03', price: 5 },
    ]),
  );
  const lot = { cost: 10 / 3, proceeds: 5, gain: 5 / 3 };
  const rows = ['2028-02-03', '2028-02-02', '2028-02-01'].map((closed) => ({ ...lot, closed }));
  same(sold, [{ year: 2028, soFar: false, rows, unknown: 0 }]);
  same(years, [{ year: 2028, shortTerm: 5 }]);
});

test('a share that was held for one year to the day is long-term in the sold lots', () => {
  const bought = { ...buy, date: '2028-03-01' };
  const { sold } = calculate(
    purchases(5, [bought, { ...sell, date: '2029-03-01' }, bought, { ...sell, date: '2029-03-02' }]),
  );
  same(sold, [{ rows: [{ term: 'long' }, { term: 'short' }] }]);
});

test('a sold lot has one rate for the day of its purchase and of its sale', () => {
  const data = purchases(5, [
    { ...buy, price: 50, currency: 'SEK' },
    { ...sell, date: '2029-01-02', price: 60, currency: 'SEK' },
  ]);
  data.portfolio.ratesByDay = { SEK: { [buy.date]: 0.1, '2029-01-02': 0.2 } };
  same(calculate(data).sold, [{ rows: [{ cost: 5, proceeds: 12, gain: 7 }] }]);
});

test('the sold lots of a year are not those of its gains in the table of the years', () => {
  for (const accounts of [[], ['ZQ1'], ['ZQ2']]) {
    const { sold, years } = calculate(taxable(...accounts));
    assert.ok(sold.length);
    const gainOf = (one: (typeof sold)[number], term: string) =>
      one.rows.reduce((sum, lot) => sum + (lot.term === term ? (lot.gain ?? 0) : 0), 0);
    for (const row of years) {
      const one = sold.find(({ year }) => year === row.year);
      same(one ? [gainOf(one, 'short'), gainOf(one, 'long')] : [0, 0], [row.shortTerm, row.longTerm]);
    }
  }
});

test('a sale without a known cost has a gain of 0, or a phone hides what a sale gained', () => {
  const data = purchases(5, [
    { ...own, symbol: 'ZQB', kind: 'transfer-in', date: '2028-01-02' },
    { ...sell, symbol: 'ZQB', date: '2029-02-01' },
    buy,
    { ...sell, date: '2030-01-02', price: 50 },
  ]);
  same(calculate(data).sold, [
    { year: 2030, soFar: true, unknown: 0 },
    { year: 2029, soFar: false, unknown: 1, rows: [{ cost: null, gain: null, proceeds: 30 }] },
  ]);
  const html = renderToStaticMarkup(createElement(Page, { ...data, query: {} }));
  const part = html.slice(html.indexOf('>Sold lots<'), html.indexOf('>Open gains<'));
  assert.match(part, /<details open=""><summary>2030 so far<\/summary>.*<details><summary>2029<\/summary>/);
  assert.match(part, /2029<\/summary>.*The gain is unknown for 1 of 1 lot\./);
  const [first = ''] = part.match(/<table.*?<\/table>/) ?? [];
  assert.deepEqual(
    [...first.matchAll(/<th scope="col">([^<]+)</g)].map((match) => match[1]),
    ['Symbol', 'Sold on', 'Gain'],
  );
  assert.deepEqual(
    [...first.matchAll(/<dt>([^<]+)</g)].map((match) => match[1]),
    ['Bought on', 'Shares', 'Proceeds', 'Cost', 'Term'],
  );
});

test('a phone hides the open gain or leaves out the purchase details', () => {
  const html = renderToStaticMarkup(createElement(Page, { ...purchases(40, [buy]), query: {} }));
  const table = html.slice(html.indexOf('>Open lots<'), html.indexOf('>Transactions<'));
  assert.deepEqual(
    [...table.matchAll(/<th scope="col">([^<]+)</g)].map((match) => match[1]),
    ['Symbol', 'Term', 'Gain'],
  );
  assert.match(table, /<summary aria-controls="[^"]+">ZQA<\/summary>/);
  assert.match(table, /<td><span>long<\/span><\/td>.*<td><span class="gain">\+\$10\.00<\/span><\/td>/);
  assert.deepEqual(
    [...table.matchAll(/<dt>([^<]+)</g)].map((match) => match[1]),
    ['Bought on', 'Shares', 'Cost', 'Value'],
  );
});

test('lots without a cost, price or exchange rate appear as zero or vanish from the counts', () => {
  const data = purchases(40, [
    { ...own, symbol: 'ZQA', kind: 'transfer-in', date: buy.date },
    { ...buy, symbol: 'ZQB' },
    { ...buy, currency: 'EUR', account: 'ZQ2' },
    { ...buy, date: '2031-01-02' },
  ]);
  same(calculate(data).open.lots, [
    { symbol: 'ZQA', account: 'ZQ1', cost: null, gain: null },
    { symbol: 'ZQA', account: 'ZQ2', value: null, gain: null },
    { symbol: 'ZQB', value: null, gain: null },
  ]);
  const html = renderToStaticMarkup(createElement(Page, { ...data, query: {} }));
  assert.match(html, /No open gains could be calculated/);
  assert.match(html, /Left out of the totals: 3 lots. Missing cost: 1. Missing price: 1. Missing exchange rate: 1/);
  assert.equal(
    html.slice(html.indexOf('>Open lots<')).match(/<td><details><summary aria-label="—: unavailable"/g)?.length,
    3,
  );
});

test('a sale that no purchase explains disappears without a word', () => {
  const text = shown([
    { ...own, kind: 'transfer-in', date: '2029-01-02', symbol: 'ZQA' },
    { ...own, kind: 'sell', date: '2029-02-01', symbol: 'ZQA', price: 50 },
    { ...own, kind: 'sell', date: '2029-03-01', symbol: 'ZQB', price: 50 },
    { account: 'ZQ1', kind: 'interest', date: '2029-03-02', amount: 5 },
  ]);
  assert.match(text, /Incomplete lot history for ZQB/);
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
  const lots = ownLots(['ZQ1'], transactions);
  const { portfolio } = choose({ ...sample.portfolio, transactions, counted, lots }, [], restriction);
  same(calculate({ market, portfolio }).years, [{ year: 2028, shortTerm: 10 }]);
});

/** The calculator's only holding, with these transactions and as many shares as they leave. */
function toSell(transactions: readonly object[], rates: Record<string, number>, quantity: number) {
  const currency = 'SEK';
  const rows = readTransactions(transactions.map((one) => ({ ...own, symbol: 'ZQC', currency, ...one })));
  const holdings = [{ account: 'ZQ1', symbol: 'ZQC', quantity, cost: null, currency }];
  const lots = ownLots(['ZQ1'], rows, holdings);
  const portfolio = { ...taxable('ZQ1').portfolio, transactions: rows, holdings, lots, ratesByDay: { SEK: rates } };
  return calculate({ market, portfolio });
}

const typed = { shares: '', price: '', short: '', long: '', state: '' };

test('a gain in another currency takes one rate for the purchase and the sale', () => {
  const bought = { kind: 'buy', date: '2029-06-01', quantity: 50, price: 30 };
  const { today, positions } = toSell([bought], { '2029-06-01': 0.097, '2030-01-02': 0.098 }, 50);
  const [position] = positions;
  assert.ok(position);
  const fields = { ...typed, shares: '50', price: String(36 * 0.098), short: '24', long: '15', state: '0' };
  const sold = { proceeds: 176.4, cost: 145.5, shortTerm: 30.9, longTerm: 0, tax: 7.416 };
  same(answer(position, today, fields), { taxed: true, sale: sold });
  // Without all three rates there is the gain, and no tax that looks like zero.
  const html = renderToStaticMarkup(createElement(Answer, { position, day: today, typed: { ...fields, state: '' } }));
  assert.match(html, /\$30\.90/);
  assert.doesNotMatch(html, /Tax in all/);
  assert.match(html, /The tax needs all three rates\./);
});

test('the price of today is not that of the first page', () => {
  const { positions } = calculate(taxable('ZQ1'));
  const [stock] = positions;
  const held = holdings({ ...sample, ...choose(sample.portfolio, ['ZQ1']) });
  const [row] = held.sections[0]?.rows ?? [];
  assert.deepEqual([stock?.symbol, stock?.price], [row?.name, row?.price]);
});

test('a sale that nobody can work out gets a gain', () => {
  const lots = [
    { acquired: '2029-01-02', quantity: 1, costPerShare: 5 },
    { acquired: null, quantity: 1, costPerShare: null },
  ];
  const position = { account: 'ZQ1', symbol: 'ZQA', complete: true, price: 9, lots };
  const says = (more: Partial<typeof typed>) => answer(position, '2030-01-02', { ...typed, price: '9', ...more });
  assert.equal(says({}), 'Enter a number of shares.');
  assert.equal(says({ shares: '1', price: '' }), 'Enter a price.');
  assert.equal(says({ shares: '0' }), 'The number of shares must be more than zero.');
  assert.equal(says({ shares: '3' }), 'That is more shares than are held.');
  assert.equal(says({ shares: '2' }), 'The cost of a lot to be sold is missing.');
  assert.equal(says({ shares: '1', short: '101', long: '0', state: '0' }), 'Every tax rate must be between 0 and 1.');
  same(says({ shares: '1' }), { sale: { shortTerm: 4, lots: [{ lot: 0 }] } });
});

test('shares that the lots do not explain can be sold as if the oldest were known', () => {
  const bought = { kind: 'buy', date: '2029-06-01', quantity: 5, price: 30 };
  for (const held of [4, 6]) {
    const { positions, withoutLots } = toSell([bought], {}, held);
    assert.deepEqual([positions.length, withoutLots.length], [0, 1]);
  }
  // One share of ZQB came without a transaction.
  const html = renderToStaticMarkup(createElement(Page, { ...taxable(), query: {} }));
  assert.match(html, /nobody can be sure of their lots:[^Z]*ZQB in ZQ1[^Z]*\.<\/p>/);
  assert.doesNotMatch(html, /<option[^>]*>ZQB/);
});

test('a field has no label, or what is typed leaves the page', () => {
  const html = renderToStaticMarkup(createElement(Page, { ...taxable(), query: {} }));
  const all = html.match(/<(input|select)[ >]/g) ?? [];
  assert.equal(all.length, 6);
  assert.equal(html.match(/<label>[^<]+<(input|select)[ >]/g)?.length, all.length);
  const source = readFileSync('src/features/tax/if-sold.tsx', 'utf8');
  assert.doesNotMatch(source, /fetch|XMLHttp|WebSocket|sendBeacon|[sS]torage|cookie|indexedDB|<form|router|history/);
});
