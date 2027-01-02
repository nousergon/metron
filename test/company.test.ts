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
  concept: 'us-gaap:LongTermDebtNoncurrent',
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

test('a part of the debt or of the cash passes for all of it', () => {
  const debts: [Record<string, number>, number | null][] = [
    [{ DebtCurrent: 15 }, null],
    [{ LongTermDebtCurrent: 10, CommercialPaper: 5 }, null],
    [{ LongTermDebtNoncurrent: 80 }, 80],
    [{ LongTermDebtNoncurrent: 80, LongTermDebtCurrent: 10, ShortTermBorrowings: 5, CommercialPaper: 4 }, 95],
    [{ LongTermDebtNoncurrent: 80, LongTermDebtCurrent: 10, DebtCurrent: 15 }, 95],
    [{ LongTermDebtAndCapitalLeaseObligations: 80, DebtCurrent: 15, LongTermDebt: 90 }, 95],
    [{ LongTermDebt: 90 }, 90],
    [{ LongTermDebt: 90, LongTermDebtCurrent: 10, CommercialPaper: 5 }, 95],
    [{ LongTermDebt: 90, CommercialPaper: 5, DebtCurrent: 15 }, 95],
    [{ LongTermDebt: 90, LongTermDebtCurrent: 10, DebtCurrent: 15 }, 95],
    [{ LongTermDebt: 90, DebtCurrent: 15 }, null],
    [{ LongTermDebt: 90, DebtCurrent: 0 }, 90],
  ];
  const cash = { ...balance, concept: 'us-gaap:CashAndCashEquivalentsAtCarryingValue', value: 20 };
  const own = { ...shares, end: balance.end, value: 10 };
  for (const [values, debt] of debts) {
    const rows = Object.entries(values).map(([name, value]) => ({ ...balance, concept: `us-gaap:${name}`, value }));
    const { leverage, valuation, reasons } = company({ facts: [...rows, cash, own], price: 2 });
    const about = JSON.stringify(values);
    assert.equal(leverage.debt, debt, about);
    assert.equal(leverage.netDebt, debt === null ? null : debt - 20, about);
    assert.equal(valuation.enterpriseValue, debt, about);
    assert.equal(reasons.debt, debt === null ? "the company doesn't report it" : undefined, about);
  }
  for (const name of [
    'AvailableForSaleSecuritiesDebtSecuritiesCurrent',
    'DebtSecuritiesAvailableForSaleExcludingAccruedInterestCurrent',
  ]) {
    const held = { ...balance, concept: `us-gaap:${name}`, value: 30 };
    assert.equal(company({ facts: [cash, held] }).leverage.cash, 50);
    const known = { ...held, concept: 'us-gaap:ShortTermInvestments', value: 40 };
    assert.equal(company({ facts: [cash, held, known] }).leverage.cash, 60);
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

test('an interim update cannot borrow the preceding quarter or an unmatched prior period', () => {
  const annual = { ...balance, concept: 'us-gaap:Revenues', start: '2030-01-01', value: 100 };
  const report = { ...balance, concept: 'us-gaap:Other', end: '2031-06-30', filed: '2031-08-01' };
  const prior = { ...annual, end: '2030-06-30', value: 40 };
  const interim = { ...annual, start: '2031-01-01', end: report.end, filed: report.filed, value: 50 };
  same(company({ facts: [report, annual, prior, interim] }).accounting.revenue, 110);
  same(company({ facts: [report, annual, prior, { ...interim, end: '2031-06-29' }] }).accounting.revenue, null);
  same(company({ facts: [report, annual, { ...prior, start: '2030-04-01' }, interim] }).accounting.revenue, null);
});

test('when gross profit is only reported for the year, interim costs fill the two interim periods', () => {
  const annual = { ...balance, concept: 'us-gaap:Revenues', start: '2030-01-01', value: 100 };
  const prior = { ...annual, end: '2030-06-30', value: 40 };
  const interim = { ...annual, start: '2031-01-01', end: '2031-06-30', filed: '2031-08-01', value: 50 };
  const facts = [
    annual,
    prior,
    interim,
    { ...annual, concept: 'us-gaap:GrossProfit', value: 60 },
    { ...prior, concept: 'us-gaap:CostOfRevenue', value: 10 },
    { ...interim, concept: 'us-gaap:CostOfRevenue', value: 30 },
  ];
  same(company({ facts }).accounting.grossMargin, 50 / 110);
});

test('a split on the filing day is already in that filing but changes the previous earnings', () => {
  const eps = { ...balance, concept: 'us-gaap:EarningsPerShareDiluted', unit: 'USD/shares', start: '2030-01-01' };
  const facts = [eps, { ...eps, start: '2029-01-01', end: '2029-12-31', filed: '2030-02-01' }];
  same(company({ facts, price: 0, splits: [{ day: eps.filed, ratio: 2 }] }), {
    valuation: { eps: 5, pe: null },
    accounting: { epsGrowth: 1 },
  });
  assert.throws(() => company({ facts, splits: [{ day: '2031-02-02', ratio: 0 }] }), /Invalid split ratio/);
});

test('every missing figure has a reason, even without a single usable fact', () => {
  for (const [facts, reason] of [
    [null, 'a fund'],
    [[], 'no report for 15 months'],
    [[balance, { ...balance, concept: 'ifrs-full:Assets', form: '20-F' }], 'reports abroad'],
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
  const securities = {
    ZQ1: {
      tickers: [
        { ticker: 'ZQNEW', from: '2030-01-01' },
        { ticker: 'ZQOLD', from: '2029-01-01' },
      ],
      companies: { '2030-01-01': 'ZQ2', '2029-01-01': 'ZQ1' },
    },
  };
  writeFileSync(join(folder, 'securities.json'), JSON.stringify({ securities }));
  const path = join(folder, 'filings', 'ZQ2.parquet');
  function writeReport(concept: string, form: string) {
    const bytes = parquetWriteBuffer({
      columnData: [
        { name: 'concept', data: [balance.concept, concept] },
        { name: 'unit', data: ['USD', 'USD'] },
        { name: 'start', data: [null, null], type: 'STRING' },
        { name: 'end', data: [balance.end, '2031-03-31'] },
        { name: 'value', data: [balance.value, 6], type: 'DOUBLE' },
        { name: 'filed', data: [balance.filed, '2031-05-01'] },
        { name: 'form', data: [balance.form, form] },
      ],
      codec: 'ZSTD',
      compressors: { ZSTD: zstdCompressSync },
    });
    writeFileSync(path, new Uint8Array(bytes));
  }
  writeReport('us-gaap:Other', '10-Q');
  assert.equal(await facts(folder, 'ZQOLD'), null);
  const [rows, concurrent] = await Promise.all([facts(folder, 'ZQNEW'), facts(folder, 'ZQNEW')]);
  assert.equal(concurrent, rows);
  same(rows, [balance]);
  assert.equal(await facts(folder, 'ZQNEW'), rows);
  same(company({ facts: rows }), { reportDay: '2031-03-31', leverage: { debt: null } });
  writeFileSync(join(folder, 'filings.json'), JSON.stringify({ others: { ZQNEW: 'ZQ3', ZQOLD: 'ZQ2' } }));
  assert.equal(await facts(folder, 'ZQNEW'), null);
  same(await facts(folder, 'ZQOLD'), [balance]);
  writeReport('ifrs-full:Assets', '40-F');
  const foreign = await facts(folder, 'ZQOLD');
  same(foreign, [balance]);
  same(company({ facts: foreign }), { leverage: { debt: null }, reasons: { debt: 'reports abroad' } });
  writeFileSync(path, 'ZQCORRUPT');
  await assert.rejects(facts(folder, 'ZQOLD'), { message: 'Cannot read filings parquet' });
  writeReport('us-gaap:Other', '10-Q');
  same(await facts(folder, 'ZQOLD'), [balance]);
  writeFileSync(join(folder, 'filings.json'), JSON.stringify({ others: [] }));
  await assert.rejects(facts(folder, 'ZQOLD'), { message: 'Invalid filings index' });
});

test('a report expires after fifteen calendar months, including a short last month', () => {
  const facts = [{ ...balance, end: '2030-11-30' }];
  same(company({ facts, today: '2032-02-29' }).leverage.debt, 5);
  same(company({ facts, today: '2032-03-01' }), {
    leverage: { debt: null },
    reasons: { debt: 'no report for 15 months' },
  });
});
