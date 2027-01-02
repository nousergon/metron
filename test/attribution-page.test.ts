import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { choose } from '../src/core/choice.ts';
import { sample } from '../src/data/sample.ts';
import { calculate, spans } from '../src/features/attribution/calculate.ts';

const bundle = buildSync({
  entryPoints: ['src/features/attribution/page.tsx'],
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
const { default: Page } = module.exports as typeof import('../src/features/attribution/page.tsx');

type Input = Parameters<typeof calculate>[0];
const text = (data: Input, span = 'month') =>
  renderToStaticMarkup(createElement(Page, { ...data, query: { span } }))
    .split(/<[^>]+>/)
    .join(' ')
    .replaceAll('&#x27;', "'")
    .replaceAll('&amp;', '&')
    .replaceAll(/\s+/g, ' ');

const data: Input = { portfolio: choose(sample.portfolio, []).portfolio, market: sample.market };
const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual}`);

test('the points of the sectors do not add up to the difference at the top, or the shares to the whole', () => {
  for (const span of Object.keys(spans) as (keyof typeof spans)[]) {
    const { result, sectors, total } = calculate(data, span);
    assert.ok(result && total);
    assert.equal(sectors.length, 11);
    const sum = (key: 'ours' | 'theirs' | 'bySectors' | 'byStocks') => sectors.reduce((all, one) => all + one[key], 0);
    close(sum('bySectors') + sum('byStocks'), result.difference);
    close(total.bySectors + total.byStocks, result.difference);
    close(result.portfolio - result.index, result.difference);
    close(sum('ours'), 1);
    close(sum('theirs'), 1);
  }
});

test('the page leaves unsaid what its figures count, or what they leave out', () => {
  const page = text(data);
  assert.match(page, /From 2029-11-30 to 2029-12-31, with the shares held on the first of these days/);
  assert.match(page, /All returns are without dividends/);
  // The broker's value of ZQE is in the whole.
  assert.match(page, /cover at most 54\.5% of the value\..*a price: ZQB\..*without a close on 2029-11-30: ZQE\./);
  const ZQE = (data.market.histories?.ZQD ?? []).map(({ day }) => ({ day, close: 50 }));
  const all = { ...data, market: { ...data.market, histories: { ...data.market.histories, ZQE } } };
  assert.doesNotMatch(text(all), /at most|without a close/);
  assert.match(page, /The index's shares are those of 2029-12-31, because older ones aren't kept/);
});

test('the points of the stocks do not add up to the difference at the top, as figures or as they are written', () => {
  for (const span of Object.keys(spans) as (keyof typeof spans)[]) {
    const { result, stocks } = calculate(data, span);
    assert.ok(result && stocks.length > 2);
    close(
      stocks.reduce((all, one) => all + one.points, 0),
      result.difference,
    );
    close(
      stocks.reduce((all, one) => all + one.share, 0),
      1,
    );
    for (const one of stocks) close(one.share * (one.return - result.index), one.points);
    assert.deepEqual(
      stocks,
      stocks.toSorted((a, b) => b.points - a.points),
    );
  }
  const page = text(data);
  assert.match(page, /Difference from the S&P 500 \+1\.34% .* Total \+1\.34% 100\.0%/);
  assert.match(page, /SPY did 1\.56 points worse than .* Against SPY, the difference would be that much higher\./);
});

test('a small difference between SPY and the sectors is told, or a larger one is not', () => {
  const at = (price: number) => {
    const indexHistory = (data.market.indexHistory ?? []).map((row) =>
      row.day === '2029-12-31' ? { ...row, close: price } : row,
    );
    return { ...data, market: { ...data.market, indexHistory } };
  };
  const first = data.market.indexHistory?.find(({ day }) => day === '2029-11-30')?.close;
  const index = calculate(data).result?.index;
  assert.ok(first && index);
  assert.doesNotMatch(text(at(first * (1.0049 + index))), /SPY did/);
  assert.match(text(at(first * (1.0051 + index))), /SPY did 0\.51 points better .* that much lower\./);
});

/** The data with other prices of one symbol. */
function priced(symbol: string, change: (row: { day: string; close: number }) => object | null): Input {
  const rows = (data.market.histories?.[symbol] ?? []).flatMap((row) => (change(row) as typeof row | null) ?? []);
  return { ...data, market: { ...data.market, histories: { ...data.market.histories, [symbol]: rows } } };
}

test('a split in the span looks like a loss, a dividend like a gain, or a sold stock is forgotten', () => {
  const before = calculate(data, 'month');
  const split = priced('ZQA', ({ day, close }) => {
    if (day < '2029-12-14') return { day, close };
    return { day, close: close / 2, ...(day === '2029-12-14' && { split: 2, dividend: 1 }) };
  });
  const after = calculate(split, 'month').result;
  assert.ok(before.result && after);
  close(after.difference, before.result.difference);
  for (const [i, one] of after.stocks.entries()) close(one.points, before.result.stocks[i]?.points ?? NaN);

  const sold = { ...data.portfolio, holdings: data.portfolio.holdings.filter(({ symbol }) => symbol !== 'ZQA') };
  assert.deepEqual(calculate({ ...data, portfolio: sold }, 'month'), before);
});

test('a change of the exchange rate is missing from the return of a stock in another currency', () => {
  const price = (data.market.histories?.ZQC ?? []).find(({ day }) => day === '2029-11-30')?.close;
  assert.ok(price);
  const flat = priced('ZQC', ({ day }) => ({ day, close: price }));
  const SEK = { ...data.portfolio.ratesByDay.SEK, '2029-12-31': 0.11 };
  const portfolio = { ...data.portfolio, ratesByDay: { SEK } };
  const industry = calculate({ ...flat, portfolio }, 'month').sectors.find(({ name }) => name === 'Industrials');
  assert.ok(typeof industry?.ourReturn === 'number');
  close(industry.ourReturn, 0.11 / 0.1 - 1);
});

test('figures are shown without a list of members, a price of a sector or the index, an evening or a stock', () => {
  const none = (one: Input) => {
    const page = text(one);
    assert.doesNotMatch(page, /%/);
    return page;
  };
  const { portfolio, market } = data;
  assert.match(
    none({ market, portfolio: { ...portfolio, sectorMembers: null } }),
    /no list of the index's members\. $/,
  );
  assert.match(
    none(priced('XLK', (row) => (row.day === '2029-12-31' ? null : row))),
    /: Information Technology \(XLK\)\./,
  );
  const indexHistory = (market.indexHistory ?? []).map((row) =>
    row.day === '2029-12-14' ? { ...row, close: 0 } : row,
  );
  assert.match(none({ portfolio, market: { ...market, indexHistory } }), /: S&P 500 \(SPY\)\./);
  assert.match(none({ market, portfolio: { ...portfolio, observations: [] } }), /no two evenings/);
  assert.match(none({ market, portfolio: { ...portfolio, securities: {} } }), /need a stock with a sector/);
  const observations = (portfolio.observations ?? []).map((one) => ({ ...one, shares: {} }));
  assert.match(none({ market, portfolio: { ...portfolio, observations } }), /No holdings on 2029-11-30\./);
});
