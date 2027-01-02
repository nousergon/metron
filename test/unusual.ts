import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { index, source } from '../src/data/source.ts';
import type { Statement } from '../src/data/statement.ts';
import type { StoredAccount } from '../src/store/portfolio.ts';

const days = ['2030-01-02', '2030-01-03', '2030-01-04', '2030-01-07'] as const;
const [first, second, , last] = days;
export const stock = 'ZQA';

function account(
  id: string,
  taxType: Statement['account']['taxType'],
  rows: Statement['holdings']['rows'],
  transactions: Statement['transactions'],
  evenings: StoredAccount['evenings'],
): StoredAccount {
  const account = { id, name: id, portfolio: 'ZQMAIN', taxType };
  return {
    account,
    holdingsDay: last,
    counted: [...transactions],
    evenings,
    statement: {
      type: 'statement',
      source: 'file',
      account,
      day: last,
      transactions,
      holdings: { complete: true, rows },
      cash: [{ currency: 'USD', amount: 10 }],
      openLots: { complete: false, rows: [] },
      closedLots: [],
    },
  };
}

function prices(currency: string, ...closes: [number, number, number, number]) {
  return { currency, rows: closes.map((close, i) => ({ day: days[i], close })) };
}

function portfolio() {
  const usd = { account: 'ZQ1', currency: 'USD', quantity: 1 };
  const transfer: Extract<Statement['transactions'][number], { kind: 'transfer-in' }> = {
    ...usd,
    key: 'ZQT2',
    date: second,
    kind: 'transfer-in',
    symbol: stock,
    costPerShare: 30,
    marketValue: 41,
    acquired: '2029-12-31',
  };
  const holding: Statement['holdings']['rows'][number] = {
    symbol: stock,
    currency: 'USD',
    quantity: 1,
    cost: transfer.costPerShare ?? null,
    value: null,
  };
  const one = account(
    'ZQ1',
    'taxable',
    [holding, { ...holding, symbol: 'ZQF', cost: 20 }],
    [{ ...usd, key: 'ZQT1', date: first, kind: 'buy', symbol: 'ZQF', price: 20 }, transfer],
    days.map((day, i) => ({
      day,
      cash: 10,
      holdings: i ? 60 + 2 * i : 20,
      shares: { ZQF: 1, ...(i && { [stock]: 1 }) },
    })),
  );
  const other = account(
    'ZQ2',
    'deferred',
    [{ ...holding, symbol: 'ZQS', currency: 'SEK', cost: 50 }],
    [{ account: 'ZQ2', currency: 'SEK', key: 'ZQT3', date: first, kind: 'buy', symbol: 'ZQS', quantity: 1, price: 50 }],
    days.map((day, i) => ({ day, cash: 10, holdings: 5 + i, shares: { ZQS: 1 } })),
  );
  const files = new Map([
    [`portfolio/${index}`, prices('USD', 90, 91, 92, 93)],
    [`portfolio/${stock}`, prices('USD', 40, 41, 42, 43)],
    ['portfolio/ZQF', prices('USD', 20, 21, 22, 23)],
    ['portfolio/ZQS', prices('SEK', 50, 60, 70, 80)],
    ['rates/SEK', prices('SEK', 0.1, 0.1, 0.1, 0.1)],
  ]);
  return { accounts: [one, other], one, other, holding, transfer, files };
}

type Case = { name: string; change: (data: ReturnType<typeof portfolio>) => void; sameText?: boolean };

export const cases: Case[] = [
  { name: 'unknown close', change: ({ files }) => assert.ok(files.delete(`portfolio/${stock}`)) },
  { name: 'unknown rate', change: ({ files }) => assert.ok(files.delete('rates/SEK')) },
  {
    name: 'unknown cost',
    change: ({ holding, transfer }) => {
      holding.cost = null;
      transfer.costPerShare = null;
    },
  },
  {
    name: 'unknown cash',
    change: ({ one }) => {
      const latest = one.evenings.at(-1);
      assert.ok(one.statement && latest);
      one.statement.cash = null;
      latest.cash = null;
    },
  },
  {
    name: 'unknown transfer value',
    change: ({ transfer }) => {
      delete transfer.marketValue;
    },
  },
  {
    name: 'unknown purchase day',
    change: ({ transfer }) => {
      delete transfer.acquired;
    },
  },
  {
    name: 'no statement',
    change: ({ other }) => {
      other.statement = null;
      other.holdingsDay = null;
      other.counted = [];
    },
  },
  {
    name: 'no evenings',
    change: ({ other }) => {
      other.evenings = [];
    },
  },
  {
    name: 'reversed',
    sameText: true,
    change: ({ accounts, files }) => {
      for (const { statement, counted, evenings } of accounts.reverse()) {
        assert.ok(statement);
        statement.holdings.rows.reverse();
        statement.transactions.reverse();
        counted.reverse();
        evenings.reverse();
      }
      for (const { rows } of files.values()) rows.reverse();
    },
  },
];

export async function unusual(t: TestContext, example?: Case) {
  const data = portfolio();
  example?.change(data);
  const market = mkdtempSync(join(tmpdir(), 'unusual-'));
  t.after(() => rmSync(market, { recursive: true, force: true }));
  for (const name of ['portfolio', 'rates']) mkdirSync(join(market, name));
  for (const [path, { currency, rows }] of data.files) {
    const bytes = parquetWriteBuffer({
      columnData: [
        { name: 'day', data: rows.map(({ day }) => day) },
        { name: 'close', data: rows.map(({ close }) => close), type: 'DOUBLE' },
        ...['dividend', 'split', 'spin_off'].map((name) => ({
          name,
          data: rows.map(() => null),
          type: 'DOUBLE' as const,
        })),
        { name: 'source', data: rows.map(() => 'sample') },
      ],
      kvMetadata: [{ key: 'collector', value: JSON.stringify({ currency, first, last }) }],
    });
    writeFileSync(join(market, `${path}.parquet`), new Uint8Array(bytes));
  }
  const about = { kind: 'stock', sector: null, currency: 'USD', last };
  const symbols = {
    [stock]: { ...about, name: 'ZQ Alpha' },
    ZQF: { ...about, name: 'ZQ Fund', kind: 'fund' },
    ZQS: { ...about, name: 'ZQ Sweden', currency: 'SEK' },
  };
  writeFileSync(join(market, 'portfolio.json'), JSON.stringify({ symbols }));
  return source(data.accounts, { market, now: `${last}T23:00:00Z` });
}
