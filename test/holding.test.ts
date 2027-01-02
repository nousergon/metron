import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { choose } from '../src/core/choice.ts';
import { ownLots, sample, sampleAt } from '../src/data/sample.ts';
import { calculate } from '../src/features/holding/calculate.ts';
import { calculate as holdings } from '../src/features/holdings/calculate.ts';
import { features, findFeature, menu } from '../src/features/list.ts';

/** The sample with more transactions, or other holdings, and the lots that follow from them. */
function changed(
  data: Parameters<typeof calculate>[0],
  transactions: typeof sample.portfolio.transactions,
  holdings = data.holdings,
) {
  const lots = ownLots(Object.keys(data.portfolio.taxTypes), transactions, holdings);
  return { ...data, holdings, portfolio: { ...data.portfolio, transactions, lots } };
}

test('hiding Holding in the menu keeps its address', () => {
  const feature = findFeature(features, 'holding');
  assert.ok(feature);
  assert.equal(feature, features.at(-1));
  assert.ok(!menu(features).some((link) => link.href === '/holding'));
});

test('the position agrees exactly with Holdings and its accounts', () => {
  const [one] = sample.holdings;
  assert.ok(one);
  const data = { ...sample, holdings: [...sample.holdings, { ...one, account: 'ZQ2' }] };
  for (const row of holdings(data, 'symbol').sections.flatMap((one) => one.rows)) {
    if (row.price === undefined) continue;
    const result = calculate(data, { symbol: row.name });
    assert.ok(result?.position);
    for (const key of ['shares', 'gain', 'value'] as const) {
      assert.deepEqual(result.position[key], row[key]);
      if (typeof row[key] === 'number')
        assert.equal(
          result.accounts.reduce((sum, account) => sum + Number(account[key]), 0),
          row[key],
        );
    }
  }
});

test('a stock has the figures of its row on Holdings, also in two accounts, and a fund has no report', () => {
  const [one] = sample.holdings;
  assert.ok(one);
  const data = { ...sample, holdings: [...sample.holdings, { ...one, account: 'ZQ2' }] };
  for (const row of holdings(data, 'symbol').sections.flatMap((one) => one.rows)) {
    if (row.price === undefined) continue;
    const position = calculate(data, { symbol: row.name })?.position;
    assert.deepEqual(position?.company, row.kind === 'fund' ? undefined : row.company);
    assert.deepEqual([position?.trading, position?.closeDay], [row.trading, row.closeDay]);
  }
});

test('the others of the sector are those of another one, stand there twice, or a stock is alone in a table', () => {
  const [one] = sample.holdings;
  assert.ok(one);
  const held = (account: string, symbol: string, quantity: number) => ({ ...one, account, symbol, quantity });
  const quote = { day: '2030-01-02', last: 10, previous: 10 };
  const technology = { kind: 'stock', sector: 'Technology' };
  const data = {
    ...sample,
    holdings: [
      held('ZQ1', 'ZQA', 1),
      held('ZQ1', 'ZQG', 2),
      held('ZQ1', 'ZQH', 2),
      held('ZQ2', 'ZQH', 3),
      held('ZQ1', 'ZQI', 9),
      held('ZQ1', 'ZQC', 9),
    ],
    market: { ...sample.market, quotes: { ZQG: quote, ZQH: quote, ZQI: quote } },
    portfolio: {
      ...sample.portfolio,
      securities: {
        ...sample.portfolio.securities,
        ZQG: technology,
        ZQH: technology,
        ZQI: { kind: 'fund', sector: 'Technology' },
      },
    },
  };
  const sector = (symbol: string) => calculate(data, { symbol })?.sector;
  assert.equal(sector('ZQA')?.name, 'Technology');
  assert.deepEqual(
    sector('ZQA')?.rows.map(({ name, value }) => [name, name === 'ZQA' ? null : value]),
    [
      ['ZQA', null],
      ['ZQH', 50],
      ['ZQG', 20],
    ],
  );
  const row = holdings(data).sections[0]?.rows[0];
  assert.deepEqual(sector('ZQH')?.rows[1]?.company, row?.company);
  assert.deepEqual([sector('ZQI'), sector('ZQC')], [null, null]);
});

test('a sold position keeps its history only in the selling account', () => {
  const held = sample.holdings.find((one) => one.symbol === 'ZQA');
  assert.ok(held);
  const { symbol, account, currency, quantity } = held;
  const sale = { kind: 'sell', symbol, account, currency, quantity, date: '2029-12-31', price: 50 } as const;
  const data = changed(
    sample,
    [...sample.portfolio.transactions, sale],
    sample.holdings.filter((one) => one.symbol !== symbol),
  );
  const result = calculate(data, { symbol });
  assert.ok(result && !result.position && result.sold.length);
  assert.deepEqual(
    result.lines.map((line) => line.points[0]?.value),
    [100, 100],
  );
  assert.ok(result.events.some((event) => event.label === 'Sale' && event.day === sale.date));
  assert.equal(calculate({ ...data, ...choose(data.portfolio, ['ZQ2']) }, { symbol }), null);
});

test('a broker price keeps the lots without inventing price history', () => {
  const fund = calculate(sample, { symbol: 'ZQE' });
  assert.ok(fund?.position && fund.open.length);
  assert.equal(fund.lines.length, 0);
  assert.equal(fund.performance['One year'], null);
  assert.equal(calculate(sample, { symbol: '<ZQ>' }), null);
});

test('a complete statement without dividends does not imply a zero yield', () => {
  const result = calculate(sample, { symbol: 'ZQA' });
  assert.equal(result?.incomplete, false);
  assert.equal(result.yieldShare, null);
  assert.match(result.yieldReason ?? '', /No dividends/);
});

test('a dividend cannot establish a yield on an incomplete statement', () => {
  const dividend = {
    kind: 'dividend',
    symbol: 'ZQB',
    account: 'ZQ1',
    currency: 'USD',
    date: '2029-06-15',
    amount: 5,
  } as const;
  const result = calculate(changed(sample, [...sample.portfolio.transactions, dividend]), { symbol: dividend.symbol });
  assert.ok(result?.incomplete);
  assert.equal(result.yieldShare, null);
});

test('a purchase or dividend that was reported late has the day on which it counts for returns', () => {
  const counted = sample.portfolio.transactions.map((one) => ({ ...one, date: '2030-01-02' }));
  const data = { ...sample, ...choose({ ...sample.portfolio, counted }, ['ZQ3']) };
  assert.ok(data.history.transactions.every((one) => one.date === '2030-01-02'));
  const late = calculate(data, { symbol: 'ZQF' });
  const known = calculate({ ...sample, ...choose(sample.portfolio, ['ZQ3']) }, { symbol: 'ZQF' });
  assert.ok(known?.open.length);
  assert.deepEqual([late?.open, late?.annual, late?.events], [known.open, known.annual, known.events]);
});

test('dividends are measured against the selected position value', () => {
  const data = { ...sample, ...choose(sample.portfolio, ['ZQ3']) };
  const result = calculate(data, { symbol: 'ZQF' });
  assert.ok(typeof result?.position?.value === 'number');
  assert.equal(result.annual.years[0]?.dividends, 5);
  assert.equal(result.yieldShare, 5 / result.position.value);
});

test('SPY returns agree with the Holdings fund before and after the close', () => {
  for (const data of [sample, sampleAt('closed')]) {
    const fund = holdings(data).funds.find((one) => one.name === 'SPY');
    const result = calculate(data, { symbol: 'ZQA' });
    assert.ok(result && typeof fund?.trading?.returnYear === 'number');
    assert.equal(result.spy['This year'], fund.trading.returnYear);
    assert.equal(result.spyEnd, result.end);
  }
});

test('a December SPY close cannot move January comparisons into the previous year', () => {
  const SPY = [
    { day: '2028-01-03', close: 5 },
    { day: '2029-12-31', close: 40 },
    { day: '2030-01-03', close: 10 },
    { day: '2030-11-29', close: 20 },
    { day: '2030-12-03', close: 40 },
    { day: '2030-12-31', close: 80 },
  ];
  const ZQA = [...SPY, { day: '2031-01-03', close: 70 }];
  const market = { ...sample.market, histories: { ...sample.market.histories, SPY, ZQA } };
  const result = calculate({ ...sample, market }, { symbol: 'ZQA' });
  assert.ok(result);
  assert.equal(result.spyEnd, '2030-12-31');
  assert.equal(result.spy['This year'], null);
  assert.equal(result.spy['One month'], 1);
  assert.equal(result.spy['One year'], 7);
  assert.equal(result.spy['Three years'], 15);
  assert.deepEqual(result.lead, { value: null, reason: 'SPY has no close of 2031-01-03.' });
  assert.equal(result.spy['Worst fall (one year)'], 0);
  assert.equal(result.spy['Volatility (one year)'], 0);
});

test('a return over years begins at its first day and is unknown one day short of it', () => {
  const rows = (first: string, close: number) => [
    { day: first, close: 5 },
    { day: '2035-01-02', close: 10 },
    { day: '2038-12-31', close: 20 },
    { day: '2039-01-02', close: 20 },
    { day: '2039-07-01', close: 30 },
    { day: '2040-01-02', close },
  ];
  const of = (first: string) => {
    const histories = { ...sample.market.histories, ZQA: rows(first, 40), SPY: rows(first, 25) };
    return calculate({ ...sample, market: { ...sample.market, histories } }, { symbol: 'ZQA' });
  };
  const result = of('2030-01-02');
  assert.deepEqual([result?.performance['Five years'], result?.performance['Ten years']], [3, 7]);
  assert.deepEqual([result?.spy['Ten years'], result?.lead], [4, 0.75]);
  assert.equal(of('2030-01-03')?.performance['Ten years'], null);
});

test('a US holiday carries the last SPY close forward without using the next one', () => {
  const { market } = sample;
  const prices = market.histories?.SPY;
  assert.ok(prices);
  const SPY = [...prices.slice(0, -1), { day: '2030-01-02', close: 90 }];
  const histories = { ...market.histories, SPY };
  const result = calculate({ ...sample, market: { ...market, histories } }, { symbol: 'ZQC' });
  const line = result?.lines[1]?.points;
  assert.ok(result && line && typeof line.at(-1)?.value === 'number');
  assert.equal(result.spyEnd, prices.at(-2)?.day);
  assert.equal(typeof result.spy['One year'], 'number');
  assert.equal(line.at(-1)?.day, result.end);
  assert.equal(line.at(-1)?.value, line.at(-2)?.value);
});

test('fractional purchases keep the dividend yield when shares differ only by rounding', () => {
  const held = sample.holdings.find((one) => one.symbol === 'ZQA');
  assert.ok(held);
  const { account, currency, symbol } = held;
  const transactions = [0.1, 0.2].map((quantity) => ({
    kind: 'buy' as const,
    account,
    currency,
    symbol,
    quantity,
    date: '2029-01-02',
    price: 50,
  }));
  const dividend = { kind: 'dividend', account, currency, symbol, date: '2029-06-15', amount: 5 } as const;
  const result = calculate(changed(sample, [...transactions, dividend], [{ ...held, quantity: 0.3 }]), { symbol });
  assert.equal(result?.incomplete, false);
  assert.ok(typeof result.position?.value === 'number');
  assert.equal(result.yieldShare, dividend.amount / result.position.value);
});

test('open lots in an account missing from the position invalidate the dividend yield', () => {
  const data = { ...sample, ...choose(sample.portfolio, []) };
  const buy = {
    kind: 'buy',
    account: 'ZQ1',
    symbol: 'ZQF',
    currency: 'USD',
    date: '2029-01-02',
    quantity: 1,
    price: 40,
  } as const;
  const result = calculate(changed(data, [...data.portfolio.transactions, buy]), { symbol: buy.symbol });
  assert.ok(result?.incomplete);
  assert.equal(result.yieldShare, null);
});

test('a bad SPY close cannot look like a holiday with an unchanged price', () => {
  const { market } = sample;
  const prices = market.histories?.SPY;
  assert.ok(prices);
  const SPY = [...prices.slice(0, -1), { day: '2029-12-31', close: 0 }];
  const histories = { ...market.histories, SPY };
  const result = calculate({ ...sample, market: { ...market, histories } }, { symbol: 'ZQA' });
  assert.ok(result?.lines[0]?.points.length);
  assert.equal(result.lines[1]?.points.at(-1)?.value, null);
  assert.equal(result.spy['This year'], null);
});

test('stale shares in one account invalidate the combined dividend yield', () => {
  const data = { ...sample, ...choose(sample.portfolio, []) };
  const held = data.holdings.find((one) => one.symbol === 'ZQF');
  assert.ok(held);
  const { symbol, currency, quantity } = held;
  const account = 'ZQ2';
  const buy = { kind: 'buy', account, symbol, currency, quantity, date: '2029-01-02', price: 40 } as const;
  const holdings = [...data.holdings, { ...held, account }];
  const result = calculate(changed(data, [...data.portfolio.transactions, buy], holdings), { symbol });
  assert.equal(result?.incomplete, false);
  assert.match(result.position?.note ?? '', /Stale shares/);
  assert.equal(result.yieldShare, null);
  assert.match(result.yieldReason ?? '', /Stale shares/);
});

const bundle = buildSync({
  entryPoints: ['src/features/holding/page.tsx'],
  bundle: true,
  format: 'cjs',
  jsx: 'automatic',
  loader: { '.css': 'empty' },
  packages: 'external',
  platform: 'node',
  write: false,
}).outputFiles[0]?.text;
assert.ok(bundle);
const module = { exports: {} };
new Function('module', 'require', bundle)(module, createRequire(import.meta.url));
const { default: Page } = module.exports as typeof import('../src/features/holding/page.tsx');

test('a sale hides what it brought, one without a known lot has an invented one, or an open lot what it is worth', () => {
  const trade = { account: 'ZQ1', symbol: 'ZQA', currency: 'USD', price: 60 } as const;
  const held = sample.holdings.filter((one) => one.symbol === 'ZQA').slice(0, 1);
  assert.ok(held[0]);
  const lots = (...kinds: ('buy' | 'sell')[]) => {
    const trades = kinds.map((kind) => ({ ...trade, kind, date: '2029-03-15', quantity: 1 }));
    const data = changed(sample, trades, held);
    const html = renderToStaticMarkup(createElement(Page, { ...data, query: { symbol: 'ZQA' } }));
    return html.replaceAll(/<[^>]*>/g, ' ').replaceAll(/\s+/g, ' ');
  };
  const unknown = lots('sell');
  assert.match(unknown, /Lots Incomplete lot history\./);
  assert.doesNotMatch(unknown, /Sold ZQ1/);
  assert.match(lots('buy', 'sell'), /Sold ZQ1 · 2029-03-15 .* 1 shares · Proceeds \$60\.00 · Cost \$60\.00 · Gain /);
  assert.match(lots('buy'), /Open ZQ1 · 2029-03-15 .* 1 shares · Value \$49\.98 · Cost \$60\.00 · Gain -\$10\.02 /);
});
