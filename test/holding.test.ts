import assert from 'node:assert/strict';
import { test } from 'node:test';
import { choose } from '../src/core/choice.ts';
import { sample, sampleAt } from '../src/data/sample.ts';
import { calculate } from '../src/features/holding/calculate.ts';
import { calculate as holdings } from '../src/features/holdings/calculate.ts';
import { features, findFeature, menu } from '../src/features/list.ts';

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

test('a sold position keeps its history only in the selling account', () => {
  const held = sample.holdings.find((one) => one.symbol === 'ZQA');
  assert.ok(held);
  const { symbol, account, currency, quantity } = held;
  const sale = { kind: 'sell', symbol, account, currency, quantity, date: '2029-12-31', price: 50 } as const;
  const data = {
    ...sample,
    holdings: sample.holdings.filter((one) => one.symbol !== symbol),
    history: { ...sample.history, transactions: [...sample.history.transactions, sale] },
  };
  const result = calculate(data, { symbol });
  assert.ok(result && !result.position && result.sold.length);
  assert.deepEqual(
    result.lines.map((line) => line.points[0]?.value),
    [100, 100],
  );
  assert.ok(result.events.some((event) => event.label === 'Sale' && event.day === sale.date));
  assert.equal(
    calculate(
      { ...data, ...choose({ ...sample.portfolio, transactions: data.history.transactions }, ['ZQ2']) },
      { symbol },
    ),
    null,
  );
});

test('a broker price keeps the lots without inventing price history', () => {
  const fund = calculate(sample, { symbol: 'ZQE' });
  assert.ok(fund?.position && fund.open.length);
  assert.equal(fund.lines.length, 0);
  assert.equal(fund.performance['One year'], null);
  assert.equal(calculate(sample, { symbol: '<ZQ>' }), null);
});

test('the chart shows the prices of another listing, or a symbol named constructor breaks the page', () => {
  const symbol = 'ZQC';
  assert.equal(calculate(sample, { symbol })?.lines.length, 2);
  const market = { ...sample.market, currencies: { ZQC: 'USD' } };
  const other = calculate({ ...sample, market }, { symbol });
  assert.deepEqual(other?.lines, []);
  assert.equal(other.performance['One year'], null);
  const held = sample.holdings.find((one) => one.symbol === symbol);
  assert.ok(held);
  const buy = {
    kind: 'buy',
    symbol,
    account: 'ZQ2',
    currency: 'USD',
    date: '2029-06-15',
    quantity: 1,
    price: 30,
  } as const;
  const history = { ...sample.history, transactions: [...sample.history.transactions, buy] };
  const both = [...sample.holdings, { ...held, account: 'ZQ2', currency: 'USD', quantity: 1 }];
  const mixed = calculate({ ...sample, market, holdings: both, history }, { symbol });
  assert.deepEqual([mixed?.listing, mixed?.lines[0]?.name], ['ZQC in USD', 'ZQC in USD']);
  assert.deepEqual(mixed?.events, [{ day: buy.date, label: 'Purchase', above: false }]);
  const holdings = sample.holdings.map((one) => (one.symbol === symbol ? { ...one, symbol: 'constructor' } : one));
  assert.deepEqual(calculate({ ...sample, holdings }, { symbol: 'constructor' })?.lines, []);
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
  const history = { ...sample.history, transactions: [...sample.history.transactions, dividend] };
  const result = calculate({ ...sample, history }, { symbol: dividend.symbol });
  assert.ok(result?.incomplete);
  assert.equal(result.yieldShare, null);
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
  assert.equal(result.spy['Worst fall (one year)'], 0);
  assert.equal(result.spy['Volatility (one year)'], 0);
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
  const history = { ...sample.history, transactions: [...transactions, dividend] };
  const result = calculate({ ...sample, holdings: [{ ...held, quantity: 0.3 }], history }, { symbol });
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
  const history = { ...data.history, transactions: [...data.history.transactions, buy] };
  const result = calculate({ ...data, history }, { symbol: buy.symbol });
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
  const history = { ...data.history, transactions: [...data.history.transactions, buy] };
  const result = calculate({ ...data, holdings, history }, { symbol });
  assert.equal(result?.incomplete, false);
  assert.match(result.position?.note ?? '', /Stale shares/);
  assert.equal(result.yieldShare, null);
  assert.match(result.yieldReason ?? '', /Stale shares/);
});
