import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { type ColumnSource, parquetWriteBuffer } from 'hyparquet-writer';
import { about, dayReturns, type History, history, quotes, rate } from '../src/data/market.ts';
import { same } from './same.ts';

function market(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'market-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'portfolio'));
  mkdirSync(join(folder, 'rates'));
  return folder;
}

const first = '2029-01-02';
const last = '2029-01-03';
const collector = { currency: 'USD', first, last };
const columns: ColumnSource[] = [
  { name: 'day', data: [last, first] },
  { name: 'close', data: [51, 100], type: 'DOUBLE' },
  { name: 'dividend', data: [0.5, null], type: 'DOUBLE' },
  { name: 'split', data: [2, null], type: 'DOUBLE' },
  { name: 'spin_off', data: [null, null], type: 'DOUBLE' },
  { name: 'source', data: ['sample', 'sample'] },
];

function parquet(folder: string, path: string, columnData = columns, metadata: object = collector) {
  const bytes = parquetWriteBuffer({
    columnData,
    codec: 'ZSTD',
    compressors: { ZSTD: zstdCompressSync },
    kvMetadata: [{ key: 'collector', value: JSON.stringify(metadata) }],
  });
  writeFileSync(join(folder, path), new Uint8Array(bytes));
}

test('a dividend on each new share counts twice after a split, even with newest rows first', async (t) => {
  const folder = market(t);
  parquet(folder, 'portfolio/ZQAA.parquet');
  const prices = await history(folder, 'ZQAA');
  assert.ok(prices);
  same(prices, {
    ...collector,
    rows: [
      { day: first, close: 100, source: 'sample' },
      { day: last, close: 51 },
    ],
  });
  same(dayReturns(prices, { dividends: true }), [0.03]);
  same(dayReturns(prices, { dividends: false }), [0.02]);
});

test('a spin-off offsets the fall in price only on its own day', () => {
  const prices: History = { ...collector, rows: [] };
  const options = { dividends: true };
  const row = { day: first, close: 100, dividend: null, split: null, spin_off: null, source: 'sample' };
  same(dayReturns(prices, options), []);
  prices.rows.push(row);
  same(dayReturns(prices, options), []);
  prices.rows.push({ ...row, day: last, close: 80, spin_off: 1.25 }, { ...row, day: '2029-01-04', close: 88 });
  same(dayReturns(prices, options), [0, 0.1]);
});

test('a bad factor spoils one return and a bad close spoils both returns that use it', () => {
  const rows = [100, 50, 55, 60, 66, 0, 10, 12].map((close, i) => ({
    day: `2029-02-0${i + 1}`,
    close,
    dividend: null,
    split: i === 1 ? 0 : null,
    spin_off: i === 3 ? -1 : null,
    source: 'sample',
  }));
  same(dayReturns({ ...collector, rows }, { dividends: true }), [null, 0.1, null, 0.1, null, null, 0.2]);
});

test('rates use the currency file and reject two closes for one day', async (t) => {
  const folder = market(t);
  parquet(folder, 'rates/EUR.parquet');
  same(await rate(folder, 'EUR'), { ...collector, rows: [{ close: 100 }, { close: 51 }] });
  parquet(folder, 'rates/EUR.parquet', [{ name: 'day', data: [first, first] }, ...columns.slice(1)]);
  await assert.rejects(rate(folder, 'EUR'), /rates duplicate day/);
});

test('missing files are unknown and paths cannot stand in for names', async (t) => {
  const folder = market(t);
  assert.equal(await history(folder, 'ZQAA'), null);
  assert.equal(await rate(folder, 'EUR'), null);
  assert.equal(await about(folder), null);
  assert.equal(await quotes(folder, new Map()), null);
  for (const name of ['../ZQAA', 'ZQAA/ZQBB', '..\\ZQAA']) {
    await assert.rejects(history(folder, name), /Invalid symbol/);
    await assert.rejects(rate(folder, name), /Invalid symbol/);
  }
});

test('file errors identify the fault without disclosing the symbol', async (t) => {
  const folder = market(t);
  const path = 'portfolio/ZQAA.parquet';
  writeFileSync(join(folder, path), 'ZQAA');
  await assert.rejects(history(folder, 'ZQAA'), { message: 'Cannot read portfolio parquet metadata' });
  parquet(folder, path, columns, { first, last });
  await assert.rejects(history(folder, 'ZQAA'), { message: 'portfolio missing currency' });
  parquet(folder, path, columns.slice(0, -1));
  await assert.rejects(history(folder, 'ZQAA'), { message: 'portfolio missing column source' });
  parquet(
    folder,
    path,
    columns.map((column) => (column.name === 'close' ? { name: 'close', data: ['51', '100'] } : column)),
  );
  await assert.rejects(history(folder, 'ZQAA'), { message: 'Invalid portfolio column close' });
  writeFileSync(join(folder, 'quotes.json'), 'ZQAA');
  await assert.rejects(quotes(folder, new Map()), { message: 'Invalid JSON in quotes.json' });
});

test('a split by nothing or a day that no calendar has reaches the calculations', async (t) => {
  const folder = market(t);
  for (const [type, path, read] of [
    ['portfolio', 'portfolio/ZQAA.parquet', () => history(folder, 'ZQAA')],
    ['rates', 'rates/EUR.parquet', () => rate(folder, 'EUR')],
  ] as const) {
    const use = (name: string, value: unknown) => {
      const changed = columns.map((one) => (one.name === name ? { ...one, data: [value, one.data[1]] } : one));
      parquet(folder, path, changed as ColumnSource[]);
      return read();
    };
    for (const name of ['split', 'spin_off'])
      for (const value of [0, -1, -0.5])
        await assert.rejects(use(name, value), { message: `Invalid ${type} column ${name}` }, `${name} ${value}`);
    for (const day of ['2030-02-30', '2029-02-29', '2030-1-02', '2030-01-02T00:00:00Z', 'soon', ''])
      await assert.rejects(use('day', day), { message: `Invalid ${type} day` }, day);
    // A part of a share for one, a leap day, and a split that the file lacks are possible.
    for (const [name, value] of [
      ['split', 0.1],
      ['split', null],
      ['spin_off', 1.25],
      ['day', '2032-02-29'],
    ] as const)
      assert.equal((await use(name, value))?.rows.at(-1)?.[name], value, `${name} ${value}`);
  }
});

test('a suspect quote is lost, or one in another currency than its file or of no interest survives', async (t) => {
  const folder = market(t);
  parquet(folder, 'portfolio/ZQAA.parquet');
  parquet(folder, 'portfolio/ZQBB.parquet', columns, { ...collector, currency: 'EUR' });
  const details = { name: 'Sample', kind: 'stock', sector: 'sample', currency: 'USD', last, problem: 'no update' };
  const portfolio = { symbols: { ZQAA: details, ZQBB: details } };
  writeFileSync(join(folder, 'portfolio.json'), JSON.stringify(portfolio));
  assert.deepEqual(await about(folder), portfolio);
  const quote = {
    last: 51,
    at: `${last}T12:00:00Z`,
    day: last,
    previous: 50,
    previous_day: first,
    currency: 'USD',
    suspect: true,
  };
  writeFileSync(
    join(folder, 'quotes.json'),
    JSON.stringify({ quotes: { ZQAA: quote, ZQBB: quote, ZQCC: quote, ZQDD: quote } }),
  );
  const files = new Map([
    ['ZQAA', await history(folder, 'ZQAA')],
    ['ZQBB', await history(folder, 'ZQBB')],
    ['ZQCC', null],
  ]);
  assert.deepEqual(await quotes(folder, files), [
    ['ZQAA', quote],
    ['ZQCC', quote],
  ]);
});

test('a bad price reaches the page or a good quote without an open is lost', async (t) => {
  const folder = market(t);
  const quote = { last: 51, at: `${last}T15:00:00Z`, day: last, previous: 50, previous_day: first, currency: 'USD' };
  const files = new Map([
    ['SPY', { ...collector, rows: [] }],
    ['ZQAA', null],
    ['ZQBB', null],
  ]);
  const ZQAA = { ...quote, open: null };
  const invalid = [0, -1, '5'];
  for (const field of ['last', 'previous', 'open']) {
    for (const price of field === 'open' ? invalid : [...invalid, null, undefined]) {
      const SPY = { ...quote, [field]: price };
      writeFileSync(join(folder, 'quotes.json'), JSON.stringify({ quotes: { SPY, ZQAA, ZQBB: quote } }));
      assert.deepEqual(await quotes(folder, files), [
        ['ZQAA', ZQAA],
        ['ZQBB', quote],
      ]);
    }
  }
});
