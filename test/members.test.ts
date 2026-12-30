import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { members, sectorMembers } from '../src/data/members.ts';

function panel(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'members-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'data');
  const published = join(folder, 'panel', 'published');
  mkdirSync(published, { recursive: true });
  function publish(number: number, day: string, contributions: string) {
    writeFileSync(join(published, `${number}.json`), JSON.stringify({ day, files: { contributions } }));
  }
  return { folder, publish };
}

function contributions(folder: string, tickers: string[]) {
  const bytes = parquetWriteBuffer({
    columnData: [
      { name: 'index', data: ['ZQIX', 'ZQIY', 'ZQIX'] },
      { name: 'ticker', data: tickers },
      { name: 'weight', data: [0.4, 1, 0.6], type: 'DOUBLE' },
      { name: 'return', data: [0.02, -0.01, null], type: 'DOUBLE' },
    ],
    codec: 'ZSTD',
    compressors: { ZSTD: zstdCompressSync },
  });
  writeFileSync(join(folder, 'panel/current.parquet'), new Uint8Array(bytes));
}

test('the highest publication number supplies both the day and the rows for one index', async (t) => {
  const { folder, publish } = panel(t);
  assert.equal(await members(folder, 'ZQIX'), null);
  publish(9, '2029-01-02', 'panel/old.parquet');
  publish(10, '2029-01-03', 'panel/current.parquet');
  contributions(folder, ['ZQAA', 'ZQAA', 'ZQCC']);
  assert.deepEqual(await members(folder, 'ZQIX'), {
    day: '2029-01-03',
    rows: [
      { symbol: 'ZQAA', weight: 0.4, return: 0.02 },
      { symbol: 'ZQCC', weight: 0.6, return: null },
    ],
  });
  assert.equal(await members(folder, 'ZQIZ'), null);
});

test('a repeated ticker within one index invalidates its contributions', async (t) => {
  const { folder, publish } = panel(t);
  publish(1, '2029-01-02', 'panel/current.parquet');
  contributions(folder, ['ZQAA', 'ZQBB', 'ZQAA']);
  await assert.rejects(members(folder, 'ZQIX'), { message: 'Duplicate contributions ticker' });
});

test('a missing published file reports the fault without the symbol', async (t) => {
  const { folder, publish } = panel(t);
  publish(1, '2029-01-02', 'panel/ZQAA.parquet');
  await assert.rejects(members(folder, 'ZQIX'), { message: 'Missing contributions file' });
});

test('neither a parent path nor a symlink can point outside the folder', async (t) => {
  const { folder, publish } = panel(t);
  const outside = join(folder, '..', 'outside.parquet');
  writeFileSync(outside, '');
  symlinkSync(outside, join(folder, 'link.parquet'));
  for (const path of ['../outside.parquet', outside, 'link.parquet']) {
    publish(1, '2029-01-02', path);
    await assert.rejects(members(folder, 'ZQIX'), /Invalid contributions path/);
  }
});

test('sector weights come from the newest snapshot and only the requested index', async (t) => {
  const { folder } = panel(t);
  assert.equal(await sectorMembers(folder, 'ZQIX'), null);
  const directory = join(folder, 'members');
  mkdirSync(directory);
  const row = { symbol: 'ZQAA', index: 'ZQIX', sector: 'Energy', weight: 2.75, as_of: '2029-01-02' };
  writeFileSync(join(directory, '9.json'), 'invalid');
  const newest = join(directory, '10.json');
  writeFileSync(newest, JSON.stringify([row, { ...row, index: 'ZQIY' }]));
  assert.deepEqual(await sectorMembers(folder, 'ZQIX'), {
    day: row.as_of,
    rows: [{ symbol: row.symbol, sector: row.sector, weight: 0.0275 }],
  });
  assert.equal(await sectorMembers(folder, 'ZQIZ'), null);
});

test('a broken snapshot cannot silently reuse old weights or mix days', async (t) => {
  const { folder } = panel(t);
  const directory = join(folder, 'members');
  mkdirSync(directory);
  const row = { symbol: 'ZQAA', index: 'ZQIX', sector: 'Energy', weight: 50, as_of: '2029-01-02' };
  writeFileSync(join(directory, '1.json'), JSON.stringify([row]));
  for (const bad of [row, { ...row, symbol: 'ZQBB', as_of: '2029-01-03' }, { ...row, symbol: 'ZQBB', weight: null }]) {
    writeFileSync(join(directory, '2.json'), JSON.stringify([row, bad]));
    await assert.rejects(sectorMembers(folder, row.index), /Duplicate index member|Invalid member/);
  }
});

test('invalid UTF-8 cannot silently change a member symbol or expose the rejected row', async (t) => {
  const { folder } = panel(t);
  const directory = join(folder, 'members');
  mkdirSync(directory);
  const bytes = Buffer.from('[{"index":"ZQIX","symbol":"ZQAA","sector":"Energy","weight":50,"as_of":"2029-01-02"}]');
  bytes[bytes.indexOf('ZQAA')] = 0xff;
  writeFileSync(join(directory, '1.json'), bytes);
  await assert.rejects(sectorMembers(folder, 'ZQIX'), { message: 'Invalid members JSON' });
});
