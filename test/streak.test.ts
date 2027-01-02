import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { type DayResult, streak } from '../src/core/streak.ts';
import { explain } from '../src/jobs/compare.ts';
import { countStreak } from '../src/jobs/streak.ts';
import { parsers } from '../src/store/db.ts';
import { upgrade } from '../src/store/upgrade.ts';

const april = [19, 20, 21, 24, 25, 26, 27, 28].map((day) => `2028-04-${day}`);
const may = [1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 15].map((day) => `2028-05-${String(day).padStart(2, '0')}`);
const days = [...april, ...may];

/** What the row is when all days up to this one are clean, but for the given ones. */
function until(last: string, other: Record<string, DayResult> = {}) {
  return streak(days.slice(0, days.indexOf(last) + 1), (day) => other[day] ?? 'clean');
}

test('ten days count without the end of a month, a missed evening is skipped, or the last one waits twice', () => {
  const ten = { days: 10, monthEnd: true, reached: true, stoppedBy: 'different', waiting: false };
  assert.deepEqual(until('2028-05-03', { '2028-04-19': 'different' }), {
    ...ten,
    from: '2028-04-20',
    to: '2028-05-03',
  });
  assert.equal(until('2028-05-03', { '2028-04-20': 'different' }).reached, false);
  const inMay = until('2028-05-15', { '2028-05-01': 'different' });
  assert.deepEqual([inMay.days, inMay.monthEnd, inMay.reached], [10, false, false]);

  const missed = until('2028-05-03', { '2028-05-02': 'not compared' });
  assert.deepEqual([missed.days, missed.stoppedBy, missed.waiting], [1, 'not compared', false]);
  const waiting = until('2028-05-04', { '2028-05-04': 'not compared', '2028-05-01': 'different' });
  assert.deepEqual([waiting.days, waiting.to, waiting.waiting], [2, '2028-05-03', true]);
  const none = {
    days: 0,
    from: null,
    to: null,
    monthEnd: false,
    reached: false,
    stoppedBy: 'not compared',
    waiting: true,
  };
  const twice = until('2028-05-04', { '2028-05-04': 'not compared', '2028-05-03': 'not compared' });
  assert.deepEqual(twice, none);

  assert.equal(until('2028-04-28').stoppedBy, 'start');
  // Nobody knows yet whether April has another day of trading.
  assert.equal(until('2028-04-28').monthEnd, false);
});

test('a figure of one side alone is no difference, or a later explanation does not count', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'streak-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'portfolio'));
  const columnData = [
    { name: 'day', data: may.slice(0, 4) },
    { name: 'close', data: [50, 0, 50, 50], type: 'DOUBLE' as const },
    ...['dividend', 'split', 'spin_off'].map((name) => ({ name, data: Array(4).fill(null), type: 'DOUBLE' as const })),
    { name: 'source', data: Array(4).fill('sample') },
  ];
  const collector = JSON.stringify({ currency: 'USD', first: may[0], last: may[3] });
  const bytes = parquetWriteBuffer({ columnData, kvMetadata: [{ key: 'collector', value: collector }] });
  writeFileSync(join(folder, 'portfolio/SPY.parquet'), new Uint8Array(bytes));

  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  await db.exec(`insert into account (id, portfolio, name, source) values ('one', 'ZQMAIN', 'ZQ One', 'file');
    insert into figure (day, portfolio, account, name, subject, side, same) values
      ('2028-05-01', 'ZQMAIN', 'ZQ One', 'cost', '', 'both', true),
      ('2028-05-02', 'ZQMAIN', 'ZQ One', 'value', '', 'both', true),
      ('2028-05-02', 'ZQMAIN', 'ZQ One', 'cost', '', 'other', null),
      ('2028-05-03', 'ZQMAIN', 'ZQ One', 'cost', '', 'both', true),
      ('2028-05-04', 'ZQOTHER', 'ZQ One', 'cost', '', 'both', true);`);
  const count = (portfolio: string) => countStreak(db, { market: folder, portfolio });
  const before = await count('ZQMAIN');
  assert.deepEqual([before.days, before.from, before.stoppedBy, before.waiting], [1, 20280503, 'different', true]);
  await explain(db, { name: 'cost', account: 'ZQ One', from: '2028-05-02', reason: 'on purpose' });
  const after = await count('ZQMAIN');
  assert.deepEqual([after.days, after.from, after.to, after.stoppedBy], [3, 20280501, 20280503, 'start']);
  // A day on which SPY has no usable close can't be compared, and it stays a day.
  await db.query("delete from figure where day = '2028-05-02'");
  // Live figures of that day are no comparison of its evening.
  await db.exec(`insert into figure (day, portfolio, account, name, subject, side, same)
    values ('2028-05-02', 'ZQMAIN', 'ZQ One', 'live.value', '', 'both', true)`);
  const gap = await count('ZQMAIN');
  assert.deepEqual([gap.days, gap.stoppedBy], [1, 'not compared']);
  await assert.rejects(count('ZQNONE'));
});
