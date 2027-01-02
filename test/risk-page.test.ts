import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sample } from '../src/data/sample.ts';
import { calculate } from '../src/features/risk/calculate.ts';
import { same } from './same.ts';

const bundle = buildSync({
  entryPoints: ['src/features/risk/page.tsx'],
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
const { default: Page } = module.exports as typeof import('../src/features/risk/page.tsx');

type Input = Parameters<typeof calculate>[0];
type Rows = { day: string; close: number; split?: number }[];

const html = (data: Input) => renderToStaticMarkup(createElement(Page, { ...data, query: {} }));
const text = (data: Input) =>
  html(data)
    .split(/<[^>]+>/)
    .join('')
    .replaceAll('&#x27;', "'")
    .replaceAll('&amp;', '&');

const indexHistory = sample.portfolio.indexHistory;
const days = indexHistory.map(({ day }) => day);
const holding = { account: 'ZQ1', symbol: 'ZQA', quantity: 1, cost: null, currency: 'USD', kind: 'stock' };

const sharesAsOf = { ZQ1: '2029-12-31', ZQ2: '2029-12-31' };
const current = { ...sample, freshness: { ...sample.freshness, sharesAsOf } };

/** The sample's market with other prices for some symbols, and one share of each of them. */
function held(histories: Record<string, Rows>, currency = 'USD'): Input {
  const symbols = Object.keys(histories);
  return {
    ...current,
    holdings: symbols.map((symbol) => ({ ...holding, symbol, currency, name: undefined })),
    market: { ...sample.market, quotes: {}, histories: { ...sample.market.histories, ...histories } },
  };
}

/** Prices whose return is a multiple of the index's, which pays its dividends. */
function times(factor: number): Rows {
  let close = 50;
  return indexHistory.map(({ day, close: now, dividend }, i, all) => {
    const before = all[i - 1]?.close;
    if (before) close *= 1 + factor * ((now + (dividend ?? 0)) / before - 1);
    return { day, close };
  });
}

test('the two parts are said to add up, or a figure of the sample is not on the page', () => {
  const { result } = calculate(sample);
  assert.ok(result);
  same(result.fromFactors ** 2 + result.ownRisk ** 2, result.volatility ** 2);
  const page = text(sample);
  for (const value of [result.volatility, result.fromFactors, result.ownRisk, result.trackingError]) {
    assert.ok(page.includes(`${(100 * value).toFixed(1)}%`));
  }
  assert.match(page, /don't add up to the expected volatility. Their squares do/);
  assert.match(page, /because there is no price or exchange rate .*: ZQE\./);
  assert.match(page, /from 2029-01-12 to 2029-12-31/);
});

test('the shares do not add up, one below zero loses its sign, or a phone shows more than it has room for', () => {
  const { holdings } = calculate(sample);
  assert.ok(holdings.length > 2);
  for (const key of ['ofValue', 'ofRisk'] as const) {
    assert.ok(Math.abs(holdings.reduce((sum, one) => sum + one[key], 0) - 1) < 1e-12);
  }
  assert.deepEqual(
    holdings,
    holdings.toSorted((a, b) => b.ofRisk - a.ofRisk),
  );
  // The smaller holding moves against the larger one, so it takes risk away.
  const against = held({ ZQA: times(1), ZQD: times(-1) });
  const two = against.holdings.map((one) => (one.symbol === 'ZQA' ? { ...one, quantity: 3 } : one));
  const page = html({ ...against, holdings: two });
  assert.match(page, /<td><span>-\d+\.\d%<\/span><\/td><td class="wide-only">.*<td class="wide-only"><span>-1\.00</);
});

test('a holding that moves twice as much as the index has another exposure, or a bar is on the wrong side', () => {
  const twice = calculate(held({ ZQA: times(2) })).result;
  same(twice?.exposures, { Market: 2, Momentum: 0, Quality: 0, 'Low volatility': 0, Value: 0, 'Smaller companies': 0 });
  const market = (rows: Rows) =>
    html(held({ ZQA: rows })).match(/Market<\/th><td>(.*?)<\/td>.*?<rect x="(.*?)".*?width="(.*?)"/);
  const [, up, from, width] = market(times(2)) ?? [];
  assert.deepEqual([up, from, Number(width).toFixed(6)], ['2.00', '0', '2.000000']);
  const [, down, left, length] = market(times(-2)) ?? [];
  assert.deepEqual([down, Number(left).toFixed(6), Number(length).toFixed(6)], ['-2.00', '-2.000000', '2.000000']);
  assert.ok(!html(sample).includes('style='));
});

test('a split on a day when only the other exchange trades, or a changed exchange rate, is lost', () => {
  const even = times(1);
  const friday = days.at(-2) ?? '';
  const saturday = new Date(Date.parse(friday) + 86_400_000).toISOString().slice(0, 10);
  assert.ok(!days.includes(saturday));
  const at = even.findIndex(({ day }) => day > saturday);
  const before = even[at - 1];
  assert.ok(before);
  const halved = [
    ...even.slice(0, at),
    { day: saturday, close: before.close / 2, split: 2 },
    ...even.slice(at).map((row) => ({ ...row, close: row.close / 2 })),
  ];
  same(calculate(held({ ZQA: halved })).result?.exposures.Market, 1);

  // The price never moves in kronor, and the krona moves as the index does.
  const krona = held({ ZQC: days.map((day) => ({ day, close: 50 })) }, 'SEK');
  const SEK = Object.fromEntries(even.map(({ day, close }) => [day, close / 500]));
  same(calculate({ ...krona, history: { ...krona.history, ratesByDay: { SEK } } }).result?.exposures.Market, 1);
});

test('a gap in the prices passes for a day without a move, or a large part is missing without a word at the top', () => {
  const gap = times(1).filter(({ day }) => day !== days.at(-9));
  const data = held({ ZQA: times(1), ZQD: gap });
  const { withoutPrices, leftOutShare, result } = calculate(data);
  assert.deepEqual(withoutPrices, ['ZQD']);
  assert.deepEqual(Object.keys(result?.holdings ?? {}), ['ZQA']);
  assert.ok(leftOutShare > 0.2);
  assert.match(text(data), /^Risk\d+\.\d% of the value of the holdings is not in these figures\./);
  assert.match(text(sample), /^RiskThe newest known shares .*: ZQ2 \(2029-12-27\)\.Expected volatility/);
  const unknown = { ...data, holdings: [...data.holdings, { ...holding, symbol: 'ZQNONE', name: undefined }] };
  const freshness = { ...current.freshness, sharesAsOf: { ZQ1: '2029-12-31' } };
  assert.match(text({ ...unknown, freshness }), /^RiskLeft out, .* unknown: ZQ2\.Left out, .* unknown: ZQNONE\./);
});

test('a broken price or adjustment of one holding takes the whole page down', () => {
  for (const broken of [{ close: 0 }, { split: 0 }, { spin_off: -1 }, { close: 0, day: days.at(-1) ?? '' }]) {
    const rows = times(1).map((row) =>
      row.day === ('day' in broken ? broken.day : days.at(-9)) ? { ...row, ...broken } : row,
    );
    const { withoutPrices, withoutValue, result } = calculate(held({ ZQA: times(1), ZQD: rows }));
    assert.deepEqual([...withoutPrices, ...withoutValue], ['ZQD']);
    same(result?.exposures.Market, 1);
  }
});

test('a factor without prices, or an index too short, still gives figures', () => {
  const histories = { ...sample.market.histories, VLUE: undefined };
  const without = { ...current, market: { ...sample.market, histories } };
  assert.match(text(without), /^RiskThere are no figures, .*: Value \(VLUE\)\.$/);
  const short = { ...current, market: { ...sample.market, indexHistory: indexHistory.slice(-252) } };
  assert.match(text(short), /no figures, .*: S&P 500 \(SPY\)\.$/);
});
