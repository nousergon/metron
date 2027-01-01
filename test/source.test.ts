import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { source } from '../src/data/source.ts';
import type { Statement } from '../src/data/statement.ts';
import { calculate } from '../src/features/holdings/calculate.ts';
import type { Data } from '../src/features/types.ts';
import type { StoredAccount } from '../src/store/portfolio.ts';
import { same } from './same.ts';

const days = ['2030-01-02', '2030-01-03'];
const now = '2030-01-03T20:00:00-05:00';

function prices(folder: string, path: string, closes: number[], currency = 'USD') {
  const nothing = closes.map(() => null);
  const bytes = parquetWriteBuffer({
    columnData: [
      { name: 'day', data: days },
      { name: 'close', data: closes, type: 'DOUBLE' },
      ...['dividend', 'split', 'spin_off'].map((name) => ({ name, data: nothing, type: 'DOUBLE' as const })),
      { name: 'source', data: closes.map(() => 'sample') },
    ],
    kvMetadata: [{ key: 'collector', value: JSON.stringify({ currency, first: days[0], last: days[1] }) }],
  });
  writeFileSync(join(folder, `${path}.parquet`), new Uint8Array(bytes));
}

function market(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'source-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  for (const name of ['portfolio', 'rates']) mkdirSync(join(folder, name));
  prices(folder, 'portfolio/SPY', [90, 91]);
  prices(folder, 'portfolio/ZQA', [40, 50]);
  prices(folder, 'portfolio/ZQC', [200, 300], 'SEK');
  prices(folder, 'portfolio/ZQOLD', [7, 8]);
  prices(folder, 'rates/SEK', [0.2, 0.1]);
  const about = { kind: 'stock', sector: null, currency: 'USD', last: days[1] };
  const symbols = { ZQA: { ...about, name: 'ZQ Alpha' }, ZQE: { ...about, name: 'ZQ Fund', kind: 'fund' } };
  writeFileSync(join(folder, 'portfolio.json'), JSON.stringify({ symbols }));
  return folder;
}

type Row = Statement['holdings']['rows'][number];
const row = (symbol: string, quantity: number, more: Partial<Row> = {}): Row => ({
  symbol,
  quantity,
  cost: null,
  currency: 'USD',
  value: null,
  ...more,
});

function account(id: string, name: string, rows: Row[], transactions: Statement['transactions'] = []): StoredAccount {
  const stored = { id, portfolio: 'ZQMAIN', name, taxType: null };
  return {
    account: stored,
    statement: {
      type: 'statement',
      source: 'file',
      day: '2030-01-03',
      account: stored,
      holdings: { complete: true, rows },
      cash: null,
      transactions,
      openLots: { complete: false, rows: [] },
      closedLots: [],
    },
    holdingsDay: '2030-01-03',
    counted: transactions.map((one) => ({ ...one, date: '2030-01-03' })),
    evenings: [
      { day: '2030-01-02', holdings: 90, cash: 10, shares: {} },
      { day: '2030-01-03', holdings: null, cash: 20, shares: null },
    ],
  };
}

test('a stored holding gets a wrong value, or none, on the holdings page', async (t) => {
  const sale = { account: 'ZQ1', date: '2030-01-02', currency: 'USD', kind: 'sell', quantity: 1, price: 7 } as const;
  const stored = [
    account(
      'ZQ1',
      'ZQ One, old',
      [row('ZQA', 2), row('ZQE', 4, { value: 100 }), row('ZQC', 3, { currency: 'SEK' }), row('ZQ 4/5', 1)],
      [{ ...sale, key: 'ZQT1', symbol: 'ZQOLD' }],
    ),
    account('ZQ2', 'ZQ Two', [row('ZQA', 1)]),
    { ...account('ZQ3', 'ZQ Two', []), statement: null, holdingsDay: null, evenings: [] },
  ];
  const data: Data = await source(stored, { market: market(t), now });
  const { sections } = calculate(data);
  same(
    sections.map(({ heading, rows }) => [heading.name, rows.map(({ name, value }) => [name, value])]),
    [
      [
        'ZQ One  old',
        [
          ['ZQA', 100],
          ['ZQE', 100],
          ['ZQC', 90],
          ['ZQ 4/5', { value: null, reason: 'Price unavailable.' }],
          ['Cash', 20],
        ],
      ],
      [
        'ZQ Two',
        [
          ['ZQA', 50],
          ['Cash', 20],
        ],
      ],
      ['ZQ Two 2', [['Cash', { value: null }]]],
    ],
  );
  same(sections[0]?.rows[1], { description: 'ZQ Fund', kind: 'fund', note: 'Broker price' });
  assert.equal(data.market.histories?.ZQOLD?.at(-1)?.close, 8);
  assert.deepEqual(data.portfolio.accounts['ZQ Two']?.[0]?.cash, { USD: 10 });
  assert.equal(data.history.transactions[0]?.date, '2030-01-03');
  assert.equal(data.portfolio.transactions[0]?.date, '2030-01-02');
  assert.deepEqual([data.portfolio.members, data.reports], [null, {}]);
  assert.deepEqual(data.freshness, {
    tradingDays: days,
    sharesAsOf: { 'ZQ One  old': '2030-01-03', 'ZQ Two': '2030-01-03' },
  });
});

test('a price or quote in another currency values a holding', async (t) => {
  const folder = market(t);
  const quote = { last: 400, at: now, day: '2030-01-03', previous: 300, previous_day: days[0], currency: 'SEK' };
  writeFileSync(join(folder, 'quotes.json'), JSON.stringify({ quotes: { ZQC: quote, ZQNONE: quote } }));
  const stored = [account('ZQ1', 'ZQ One', [row('ZQC', 2, { value: 60 })])];
  const data = await source(stored, { market: folder, now });
  assert.equal(calculate(data).sections[0]?.rows[0]?.value, 60);
  assert.deepEqual(data.market.quotes, {});
});

test('a folder without SPY gives pages without a trading calendar', async (t) => {
  const folder = market(t);
  rmSync(join(folder, 'portfolio/SPY.parquet'));
  await assert.rejects(source([account('ZQ1', 'ZQ One', [])], { market: folder, now }), /Missing prices of SPY/);
});
