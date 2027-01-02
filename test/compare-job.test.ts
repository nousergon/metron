import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { parquetWriteBuffer } from 'hyparquet-writer';
import type { NamedFigure } from '../src/core/compare.ts';
import { savedQuotes } from '../src/data/market.ts';
import { source } from '../src/data/source.ts';
import { features } from '../src/features/list.ts';
import { explain, readFigures, storeComparison } from '../src/jobs/compare.ts';
import { liveFigures, figures as named } from '../src/jobs/figures.ts';
import { parsers } from '../src/store/db.ts';
import { load } from '../src/store/portfolio.ts';
import { takeIn } from '../src/store/take-in.ts';
import { upgrade } from '../src/store/upgrade.ts';

const day = '2030-01-03';
const portfolio = 'ZQMAIN';
type Line = { account?: unknown; name?: unknown; subject?: unknown; value?: unknown; portfolio?: string };
const line = (one: Line) => JSON.stringify({ portfolio, account: 'ZQ One', name: 'value', subject: null, ...one });
const list = (...lines: Line[]) => readFigures(lines.map(line).join('\n'), portfolio);

const figures = async (db: PGlite) =>
  (await db.query<Record<string, unknown>>('select * from figure order by day, account, name, subject')).rows;

test('a second run keeps rows of the first, touches another day, or a run cut short leaves neither', async (t) => {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  const ours = list({ value: 50 }, { name: 'cost', value: 20 }, { name: 'cash', value: null });
  const before = list({ value: 50 }, { name: 'gain', value: 30 });
  await storeComparison(db, { day: '2030-01-02', portfolio, other: before, ours });
  await storeComparison(db, { day, portfolio, other: before, ours });
  const other = list({ value: 50.001 }, { name: 'cost', value: 30 }, { name: 'price', subject: 'ZQA', value: 7 });
  const result = {
    day: 20300103,
    compared: 2,
    same: 1,
    different: 1,
    explained: 0,
    onlyOther: 1,
    onlyOurs: 1,
    differ: { cost: 1 },
  };
  assert.deepEqual(await storeComparison(db, { day, portfolio, other, ours }), result);
  const stored = await figures(db);
  assert.equal(stored.filter((one) => one.day === '2030-01-02').length, 4);
  const second = stored.filter((one) => one.day === day);
  assert.deepEqual(
    second.map((one) => [one.name, one.subject, one.ours, one.other, one.side, one.same]),
    [
      ['cash', '', null, null, 'ours', null],
      ['cost', '', 20, 30, 'both', false],
      ['price', 'ZQA', null, 7, 'other', null],
      ['value', '', 50, 50.001, 'both', true],
    ],
  );
  await assert.rejects(storeComparison(db, { day, portfolio, other: list({ name: 'gain', value: 1 }), ours }));
  await db.exec('alter table figure add check (ours is distinct from 60)');
  await assert.rejects(storeComparison(db, { day, portfolio, other, ours: list({ value: 60 }) }));
  assert.deepEqual(await figures(db), stored);
});

test('an explanation hides an earlier day, another name or another account, or the difference itself', async (t) => {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  const both = (value: number) =>
    list({ value }, { account: 'ZQ Two', value }, { name: 'cost', value }, { account: 'ZQ Two', name: 'cost', value });
  const counts = async (day: string) => {
    const { different, explained, differ } = await storeComparison(db, {
      day,
      portfolio,
      other: both(20),
      ours: both(30),
    });
    return { different, explained, differ };
  };
  await explain(db, { name: 'cost', account: 'ZQ One', from: day, reason: 'first' });
  await explain(db, { name: 'cost', account: 'ZQ One', from: day, reason: 'second' });
  assert.deepEqual((await db.query('select reason from explained')).rows, [{ reason: 'second' }]);
  assert.deepEqual(await counts('2030-01-02'), { different: 4, explained: 0, differ: { cost: 2, value: 2 } });
  assert.deepEqual(await counts(day), { different: 3, explained: 1, differ: { cost: 1, value: 2 } });
  assert.equal((await figures(db)).filter((one) => one.day === day && one.same === false).length, 4);
  await explain(db, { name: 'cost', account: '', from: day, reason: 'all' });
  assert.deepEqual(await counts('2030-01-04'), { different: 2, explained: 2, differ: { value: 2 } });
});

function prices(folder: string, symbol: string, closes: Record<string, number>) {
  const days = Object.keys(closes);
  const nothing = days.map(() => null);
  const columnData = [
    { name: 'day', data: days },
    { name: 'close', data: Object.values(closes), type: 'DOUBLE' as const },
    ...['dividend', 'split', 'spin_off'].map((name) => ({ name, data: nothing, type: 'DOUBLE' as const })),
    { name: 'source', data: days.map(() => 'sample') },
  ];
  const collector = JSON.stringify({ currency: 'USD', first: days[0], last: days.at(-1) });
  const bytes = parquetWriteBuffer({ columnData, kvMetadata: [{ key: 'collector', value: collector }] });
  writeFileSync(join(folder, `portfolio/${symbol}.parquet`), new Uint8Array(bytes));
}

function market(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'compare-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'portfolio'));
  for (const symbol of ['SPY', 'ZQA']) prices(folder, symbol, { [day]: 50 });
  return folder;
}

test('a command prints what is private, stores a part of bad input, or compares a day without an evening', async (t) => {
  const folder = market(t);
  const data = join(folder, 'database');
  async function database<T>(use: (db: PGlite) => Promise<T>) {
    const db = new PGlite(data, { parsers });
    try {
      return await use(db);
    } finally {
      await db.close();
    }
  }
  const row = { symbol: 'ZQA', quantity: 2, cost: 70, currency: 'USD', value: null };
  const statement = {
    type: 'statement',
    source: 'file',
    day,
    account: { id: 'ZQ1', portfolio, name: 'ZQ One', taxType: null },
    holdings: { complete: true, rows: [row] },
    cash: [],
    transactions: [],
    openLots: { complete: true, rows: [] },
    closedLots: [],
  };
  const evening = { type: 'evening', account: 'ZQ1', day, value: 100, cost: 70, cash: 20, shares: { ZQA: 2 } };
  await database(async (db) => {
    await upgrade(db);
    await takeIn(db, JSON.stringify(statement));
  });

  // The real entry point, with PGlite in place of the connection.
  const resolve = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const source = `import { PGlite } from ${JSON.stringify(import.meta.resolve('@electric-sql/pglite'))};
    import { parsers } from ${resolve('../src/store/db.ts?real')};
    export async function open() {
      const db = new PGlite(${JSON.stringify(data)}, { parsers });
      return { query: db.query.bind(db), end: () => db.close() };
    }`;
  const hook = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      if (url === ${resolve('../src/store/db.ts')}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} };
      return next(url, context);
    } });`;
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const args = ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, entry];
  function run(input: string, options = ['compare', '--market', folder, '--portfolio', portfolio]) {
    const env = { ...process.env, METRON_DATABASE_URL: 'ZQTEST' };
    const { status, stdout, stderr } = spawnSync(process.execPath, [...args, ...options], {
      encoding: 'utf8',
      env,
      input,
    });
    assert.doesNotMatch(stdout + stderr, /ZQ|secret|41|42/);
    return [status, stdout, stderr];
  }

  const good = [
    line({ name: 'price', subject: 'ZQA', value: 50 }),
    line({ value: 42 }),
    line({ account: 'all', value: 41 }),
    line({ name: 'secret', value: 41 }),
  ];
  assert.deepEqual(run(good.join('\n')), [1, '', 'Error: compare finding the evening\n']);
  await database((db) => takeIn(db, JSON.stringify(evening)));
  for (const bad of [
    '',
    'secret',
    'null',
    line({ value: '41' }),
    line({ subject: '' }),
    line({ portfolio: 'ZQOTHER' }),
  ]) {
    const [status, stdout, stderr] = run(bad && `${good.join('\n')}\n${bad}\n`);
    assert.deepEqual([status, stdout, stderr], [1, '', 'Error: compare standard input\n']);
  }
  assert.deepEqual(await database(figures), []);

  const [status, stdout, stderr] = run(good.join('\n'));
  assert.deepEqual([status, stderr], [0, '']);
  const { onlyOurs, ...rest } = JSON.parse(String(stdout));
  assert.deepEqual(rest, {
    day: 20300103,
    compared: 3,
    same: 1,
    different: 2,
    explained: 0,
    onlyOther: 1,
    differ: { value: 2 },
  });
  assert.equal((await database(figures)).length, 4 + onlyOurs);

  const why = ['explain', '--name', 'value', '--reason', 'secret'];
  for (const bad of [
    why,
    [...why, '--from', '2030-02-30'],
    [...why, '--from', day, '--reason', ' '],
    [...why, '--from', day, '--account', ''],
    [...why, '--from', day, '--market', folder],
    ['explain', '--name', 'value', '--reason', ' ', '--from', day],
  ]) {
    assert.deepEqual(run('', bad), [1, '', 'Error: explain arguments\n']);
  }
  assert.deepEqual(run('', [...why, '--from', day, '--account', 'all']), [0, '{"explained":1}\n', '']);
  const counted = JSON.parse(String(run(good.join('\n'))[1]));
  assert.deepEqual([counted.different, counted.explained, counted.differ], [1, 1, { value: 1 }]);

  // Live quotes of a day that has no evening yet.
  const path = join(folder, 'saved.json');
  const quote = { last: 60, at: '2030-01-04T15:00:00Z', day: '2030-01-04', previous: 50, currency: 'USD' };
  writeFileSync(path, JSON.stringify({ quotes: { SPY: quote, ZQA: quote } }));
  const live = ['compare', '--market', folder, '--portfolio', portfolio, '--quotes'];
  const [, output] = run(line({ name: 'live.value', subject: 'ZQA', value: 120 }), [...live, path]);
  assert.deepEqual([JSON.parse(String(output)).day, JSON.parse(String(output)).same], [20300104, 1]);
  const missing = [1, '', 'Error: compare reading the quotes\n'];
  assert.deepEqual(run(line({ name: 'live.value', value: 120 }), [...live, join(folder, 'none')]), missing);
});

test('live figures change with the next close, replace those of the evening, or are replaced by them', async (t) => {
  const folder = market(t);
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  const row = { symbol: 'ZQA', quantity: 3, cost: 30, currency: 'USD', value: null };
  const statement = {
    type: 'statement',
    source: 'file',
    day: '2030-01-02',
    account: { id: 'ZQ1', portfolio, name: 'ZQ One', taxType: null },
    holdings: { complete: true, rows: [row, { ...row, symbol: 'ZQB', quantity: 2 }] },
    cash: [{ currency: 'USD', amount: 4 }],
    transactions: [],
    openLots: { complete: true, rows: [] },
    closedLots: [],
  };
  const evening = { type: 'evening', account: 'ZQ1', value: 70, cost: 60, shares: { ZQA: 3, ZQB: 2 } };
  const before = { ...evening, day: '2030-01-02', cash: 4 };
  await takeIn(db, [statement, before].map((one) => JSON.stringify(one)).join('\n'));
  // The index has no close of the day on which another market closed last.
  prices(folder, 'SPY', { '2030-01-01': 50 });
  prices(folder, 'ZQA', { '2030-01-01': 10, '2030-01-02': 20 });
  prices(folder, 'ZQB', { '2030-01-01': 4, '2030-01-02': 5 });

  const path = join(folder, 'saved.json');
  const quote = { last: 22, at: `${day}T15:00:00Z`, day, previous: 20, previous_day: '2030-01-02', currency: 'USD' };
  const save = (quotes: object) => writeFileSync(path, JSON.stringify({ quotes }));
  const spy = { ...quote, last: 51, previous: 50, at: `${day}T15:01:00Z` };
  async function live() {
    const saved = await savedQuotes(path);
    return liveFigures(
      await named(features, portfolio, await source(await load(db, portfolio), { market: folder, saved })),
    );
  }
  save({ SPY: spy, ZQA: quote });
  const ours = await live();
  assert.deepEqual(
    ours.map(({ account, name, subject, value }) => [account, name, subject, value].join(' ')),
    [
      'ZQ One live.change.day  6',
      'ZQ One live.change.day ZQA 6',
      'ZQ One live.change.day ZQB ',
      'ZQ One live.price ZQA 22',
      'ZQ One live.price ZQB 5',
      'ZQ One live.value  80',
      'ZQ One live.value ZQA 66',
      'ZQ One live.value ZQB 10',
      'all live.change.day  6',
      'all live.value  80',
    ],
  );
  assert.ok(ours.find(({ name, subject }) => name === 'live.change.day' && subject === 'ZQB')?.reason);
  for (const [symbol, close] of Object.entries({ SPY: 52, ZQA: 23, ZQB: 6 })) {
    prices(folder, symbol, { '2030-01-02': { SPY: 50, ZQA: 20, ZQB: 5 }[symbol] ?? 0, [day]: close, '2030-01-04': 9 });
  }
  await takeIn(db, JSON.stringify({ ...evening, day, cash: 9 }));
  assert.deepEqual(await live(), ours);

  const stored = async () =>
    (await figures(db)).map((one) => [one.name, one.subject, one.ours, one.other, one.same].join(' '));
  const store = (some: NamedFigure[], other = some) => storeComparison(db, { day, portfolio, other, ours: some });
  const close = list({ value: 70 });
  await store(close);
  // Money is the same up to a cent.
  const theirs = ours.map((one) => ({ ...one, value: one.value && one.value + 0.009 }));
  assert.equal((await store(ours, theirs)).different, 0);
  const both = await stored();
  assert.equal(both.length, close.length + ours.length);
  await store(ours, theirs);
  await store(close);
  assert.deepEqual(await stored(), both);
  await assert.rejects(store(close, [...close, ...ours]));

  for (const bad of [
    {},
    { SPY: { ...spy, at: 'ZQ' } },
    { SPY: { ...spy, day: undefined } },
    { SPY: spy, ZQA: { ...quote, day: '2030-01-04' } },
    { SPY: spy, ZQA: { ...quote, last: null } },
    { SPY: spy, ZQA: { ...quote, last: '22' } },
    { SPY: spy, ZQA: { ...quote, previous: true } },
    { SPY: spy, ZQA: { ...quote, open: 0 } },
    { SPY: spy, ZQA: { ...quote, at: day } },
    { SPY: spy, ZQA: { ...quote, at: '2030-01-05T15:00:00Z' } },
    // Yesterday's price, which would count as the one of today.
    { SPY: spy, ZQA: { ...quote, at: '2030-01-02T15:00:00Z' } },
    { SPY: spy, 'ZQC.ZQ': { ...quote, at: '2030-01-01T15:00:00Z' } },
    { SPY: spy, ZQA: { ...quote, at: `${day}Z` } },
    { SPY: spy, ZQA: { ...quote, at: `${day}T15:00` } },
    // Without a quote of the index nobody knows from which day the changes are.
    { ZQA: quote },
    { SPY: { ...spy, currency: 'SEK' }, ZQA: quote },
    { SPY: { ...spy, at: `${day}T02:00:00Z` }, ZQA: quote },
  ]) {
    save(bad);
    await assert.rejects(live());
  }
  // It is the next day in Tokyo when New York has the evening before.
  save({ SPY: spy, ZQA: quote, 'ZQC.ZQ': { ...quote, at: '2030-01-02T23:30:00Z' } });
  assert.deepEqual(await live(), ours);
  // JavaScript reads February 29 as March 1.
  const leap = { ...quote, at: '2030-02-29T15:00:00Z', day: '2030-03-01' };
  save({ SPY: leap, ZQA: leap });
  await assert.rejects(savedQuotes(path));
  await assert.rejects(savedQuotes(join(folder, 'none.json')));
});
