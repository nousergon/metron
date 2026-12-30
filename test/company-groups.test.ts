import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sample } from '../src/data/sample.ts';
import { calculate } from '../src/features/holdings/calculate.ts';
import { groups } from '../src/features/holdings/groups/list.ts';
import { same } from './same.ts';

test('company columns keep report order, date and missing reasons even for a fund', () => {
  const rows = calculate(sample).sections.flatMap(({ rows }) => rows);
  const fund = rows.find((row) => row.name === 'ZQE');
  assert.ok(fund);
  const reported = rows.filter((row) => row.company?.reportDay);
  assert.equal(reported.length, 2);
  for (const row of reported) {
    assert.ok(row.company);
    for (const key of ['valuation', 'leverage', 'accounting'] as const) {
      const group = groups.find(({ name }) => name.toLowerCase() === key);
      assert.ok(group);
      const figures: [string, number | null][] = Object.entries(row.company[key]);
      assert.deepEqual(
        group.columns.map(({ key }) => key),
        figures.map(([key]) => key),
      );
      for (const [index, column] of group.columns.entries()) {
        const value = figures[index]?.[1];
        assert.equal(typeof value, 'number');
        same(column.get(row), { value, reason: 'Report of 2029-12-31' });
        same(column.get(fund), { value: null, reason: 'a fund' });
      }
    }
  }
});

test('a price change revalues the same report after combining accounts in dollars', () => {
  const holding = sample.holdings.find(({ symbol }) => symbol === 'ZQA');
  assert.ok(holding);
  const holdings = ['ZQ1', 'ZQ2'].map((account) => ({ ...holding, currency: 'SEK', account }));
  for (const close of [50, 80]) {
    const market = {
      now: sample.market.now,
      rates: sample.market.rates,
      closes: { ZQA: { close, day: '2029-12-31' } },
    };
    const row = calculate({ ...sample, market, holdings }, 'symbol').sections[0]?.rows[0];
    assert.ok(row && typeof row.price === 'number');
    const price = close * market.rates.SEK;
    same(row.price, price);
    same(row.company?.valuation, { marketCap: price * 50_000_000, pe: price / 4, pb: price / 18, ps: price / 20 });
  }
});

test('a missing filing does not label a stock as a fund', () => {
  const reports = { ZQA: null };
  const row = calculate({ ...sample, reports }).sections[0]?.rows.find(({ name }) => name === 'ZQA');
  same(row?.company, { valuation: { pe: null }, reasons: { pe: 'no report for 15 months' } });
});

test('a cached report stops supplying figures when the market date passes its expiry', () => {
  const market = { ...sample.market, now: '2031-04-01T11:00:00-04:00' };
  const row = calculate({ ...sample, market }).sections[0]?.rows.find(({ name }) => name === 'ZQA');
  same(row?.company, { valuation: { pe: null }, reasons: { pe: 'no report for 15 months' } });
});
