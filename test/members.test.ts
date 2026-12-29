import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { members } from '../src/data/members.ts';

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
