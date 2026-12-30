import assert from 'node:assert/strict';
import { test } from 'node:test';
import { span } from '../src/attribution/span.ts';

const stock = { symbol: 'ZQAA', kind: 'stock', sector: 'Technology', value: 60, return: 0.1 };
const input = {
  holdings: [stock, { ...stock, symbol: 'ZQBB', sector: 'Financial Services', value: 40, return: -0.02 }],
  members: {
    day: '2029-01-02',
    rows: [
      { symbol: 'ZQAA', sector: 'Information Technology', weight: 0.2 },
      { symbol: 'ZQCC', sector: 'Technology', weight: 0.1 },
      { symbol: 'ZQBB', sector: 'Financials', weight: 0.7 },
    ],
  },
  sectorReturns: { XLK: 0.05, XLF: 0.01 },
  indexReturn: 0.023,
};

function close(actual: number, expected: number) {
  assert.ok(Math.abs(actual - expected) < 1e-12);
}

test('stock and sector points reconcile to the weighted index even when SPY differs', () => {
  const reversed = { ...input, holdings: [...input.holdings].reverse() };
  const before = structuredClone(reversed);
  const result = span(reversed);
  assert.deepEqual(reversed, before);
  assert.ok(result);
  assert.equal(result.day, input.members.day);
  close(result.portfolio, 0.052);
  close(result.index, 0.022);
  close(result.spyGap, 0.001);
  close(result.difference, 0.03);
  close(result.bySectors, 0.012);
  close(result.byStocks, 0.018);
  close(
    result.stocks.reduce((sum, one) => sum + one.points, 0),
    result.difference,
  );
  close(
    result.sectors.reduce((sum, one) => sum + one.total, 0),
    result.difference,
  );
  assert.equal(result.stocks[0]?.symbol, stock.symbol);
  assert.ok(result.stocks[0]);
  close(result.stocks[0].points, 0.6 * (stock.return - result.index));
  assert.equal(result.sectors.length, 2);
});

test('excluded assets reduce coverage without diluting stock points', () => {
  const excluded = [
    { ...stock, symbol: 'ZQCC', kind: 'fund' },
    { ...stock, symbol: 'ZQDD', kind: 'bond' },
    { ...stock, symbol: 'ZQEE', sector: 'ZQOther' },
    { ...stock, symbol: 'ZQFF', return: null },
  ];
  const result = span({ ...input, holdings: [stock, ...excluded] });
  assert.ok(result);
  assert.deepEqual(
    result.leftOut,
    excluded.map(({ symbol }) => symbol),
  );
  close(result.covered, 0.2);
  assert.equal(result.stocks.length, 1);
  assert.ok(result.stocks[0]);
  close(result.stocks[0].points, stock.return - result.index);
  assert.equal(span({ ...input, holdings: excluded }), null);
});

test('a missing return even for an unheld index sector cannot count as zero', () => {
  assert.equal(span({ ...input, holdings: [stock], sectorReturns: { XLK: 0 } }), null);
});
