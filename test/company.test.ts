import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { type CompanyInput, company } from '../src/core/company.ts';
import { facts } from '../src/data/filings.ts';
import { answers, same } from './same.ts';

type Case = { case: string; input: CompanyInput; expected: Record<string, unknown> };
const cases = (answers('company') as { cases: Case[] }).cases;

for (const one of cases) {
  test(one.case, () => same(company(one.input), one.expected));
}

const balance = {
  concept: 'us-gaap:DebtCurrent',
  unit: 'USD',
  end: '2030-12-31',
  value: 5,
  filed: '2031-02-01',
  form: '10-K',
};
const shares = { ...balance, concept: 'dei:EntityCommonStockSharesOutstanding', unit: 'shares', end: '2030-06-14' };

test('a balance and a share count exactly 200 days old need neither a year of earnings nor a price', () => {
  const facts = Object.freeze([balance, shares]);
  same(company({ facts, price: 2 }).valuation.marketCap, 10);
  same(company({ facts: [balance, { ...shares, end: '2030-06-13' }], price: 2 }).valuation.marketCap, null);
  for (const price of [0, null]) {
    same(company({ facts, price }), {
      valuation: { marketCap: null },
      leverage: { debt: 5 },
      reasons: { eps: "the company doesn't report it" },
    });
  }
});

test('a later filing wins within the preferred name, including at the year and report date limits', () => {
  const revenue = { ...balance, concept: 'us-gaap:Revenues', end: '2030-12-21', value: 1.234567890123 };
  for (const length of [349, 350, 380, 381]) {
    const start = new Date(Date.parse(revenue.end) - length * 86_400_000).toISOString().slice(0, 10);
    const facts = [
      balance,
      { ...revenue, start },
      { ...revenue, start, filed: '2031-01-01', value: 2 },
      { ...revenue, start, concept: 'us-gaap:RevenueFromContractWithCustomerIncludingAssessedTax', value: 3 },
    ];
    assert.equal(company({ facts }).accounting.revenue, length === 350 || length === 380 ? revenue.value : null);
  }
});

test('a split on the filing day is already in that filing but changes the previous earnings', () => {
  const eps = { ...balance, concept: 'us-gaap:EarningsPerShareDiluted', unit: 'USD/shares', start: '2030-01-01' };
  const facts = [eps, { ...eps, start: '2029-01-01', end: '2029-12-31', filed: '2030-02-01' }];
  same(company({ facts, splits: [{ day: eps.filed, ratio: 2 }] }), {
    valuation: { eps: 5 },
    accounting: { epsGrowth: 1 },
  });
});

test('every missing figure has a reason, even without a single usable fact', () => {
  for (const [facts, reason] of [
    [null, 'a fund'],
    [[], 'no report for 15 months'],
    [[{ ...balance, concept: 'ifrs-full:Assets', form: '20-F' }], 'reports abroad'],
  ] as const) {
    const result = company({ facts });
    for (const group of [result.valuation, result.leverage, result.accounting]) {
      for (const [key, value] of Object.entries(group)) {
        assert.equal(value, null);
        assert.equal(result.reasons[key], reason);
      }
    }
  }
  same(company({ facts: [balance, { ...balance, concept: 'us-gaap:StockholdersEquity', value: 0 }] }).reasons, {
    debtToEquity: 'negative',
  });
});

test('only the latest ticker and company count, and an explicit mapping takes precedence', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'filings-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'filings'));
  const securities = { ZQ1: { tickers: ['ZQOLD', 'ZQNEW'], companies: ['ZQ1', 'ZQ2'] } };
  writeFileSync(join(folder, 'securities.json'), JSON.stringify({ securities }));
  const bytes = parquetWriteBuffer({
    columnData: [
      { name: 'concept', data: [balance.concept, 'us-gaap:Other'] },
      { name: 'unit', data: ['USD', 'USD'] },
      { name: 'start', data: [null, null], type: 'STRING' },
      { name: 'end', data: [balance.end, '2031-03-31'] },
      { name: 'value', data: [5, 6], type: 'DOUBLE' },
      { name: 'filed', data: [balance.filed, '2031-05-01'] },
      { name: 'form', data: ['10-K', '10-Q'] },
    ],
    codec: 'ZSTD',
    compressors: { ZSTD: zstdCompressSync },
  });
  writeFileSync(join(folder, 'filings', 'ZQ2.parquet'), new Uint8Array(bytes));
  assert.equal(await facts(folder, 'ZQOLD'), null);
  const rows = await facts(folder, 'ZQNEW');
  same(rows, [balance]);
  same(company({ facts: rows }), { reportDay: '2031-03-31', leverage: { debt: null } });
  writeFileSync(join(folder, 'filings.json'), JSON.stringify({ others: { ZQNEW: 'ZQ3', ZQOLD: 'ZQ2' } }));
  assert.equal(await facts(folder, 'ZQNEW'), null);
  same(await facts(folder, 'ZQOLD'), [balance]);
});

test('a report expires after fifteen calendar months, including a short last month', () => {
  const facts = [{ ...balance, end: '2030-11-30' }];
  same(company({ facts, today: '2032-02-29' }).leverage.debt, 5);
  same(company({ facts, today: '2032-03-01' }), {
    leverage: { debt: null },
    reasons: { debt: 'no report for 15 months' },
  });
});
