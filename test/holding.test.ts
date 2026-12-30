import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sample } from '../src/data/sample.ts';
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
  assert.equal(calculate(data, { symbol, account: 'ZQ2' }), null);
});

test('a broker price keeps the lots without inventing price history', () => {
  const fund = calculate(sample, { symbol: 'ZQE' });
  assert.ok(fund?.position && fund.open.length);
  assert.equal(fund.lines.length, 0);
  assert.equal(fund.performance['One year'], null);
  assert.equal(calculate(sample, { symbol: '<ZQ>' }), null);
});

test('an incomplete statement cannot establish a zero dividend yield', () => {
  const result = calculate(sample, { symbol: 'ZQB' });
  assert.ok(result?.incomplete);
  assert.equal(result.yieldShare, null);
});

test('dividends are measured against the selected position value', () => {
  const { portfolio } = sample;
  const data = {
    ...sample,
    holdings: portfolio.holdings,
    history: { ...sample.history, transactions: portfolio.transactions },
  };
  const result = calculate(data, { symbol: 'ZQF', account: 'ZQ3' });
  assert.ok(typeof result?.position?.value === 'number');
  assert.equal(result.annual.years[0]?.dividends, 5);
  assert.equal(result.yieldShare, 5 / result.position.value);
});
