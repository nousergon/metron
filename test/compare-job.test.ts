import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { explain, readFigures, storeComparison } from '../src/jobs/compare.ts';
import { parsers } from '../src/store/db.ts';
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

test('the live figures of a day replace those of its evening, or the reverse', async (t) => {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  const evening = list({ value: 50 }, { name: 'price', subject: 'ZQA', value: 7 });
  const live = (value: number) => readFigures(line({ name: 'live.value', value }), portfolio, true);
  const store = (ours: ReturnType<typeof list>) => storeComparison(db, { day, portfolio, other: ours, ours });
  for (const ours of [evening, live(60), live(70), evening]) await store(ours);
  assert.deepEqual(
    (await figures(db)).map((one) => [one.name, one.ours]),
    [
      ['live.value', 70],
      ['price', 7],
      ['value', 50],
    ],
  );
  assert.throws(() => list({ name: 'live.value', value: 1 }));
  assert.throws(() => readFigures(line({ value: 1 }), portfolio, true));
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

function market(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'compare-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'portfolio'));
  for (const symbol of ['SPY', 'ZQA']) {
    const columnData = [
      { name: 'day', data: [day] },
      { name: 'close', data: [50], type: 'DOUBLE' as const },
      ...['dividend', 'split', 'spin_off'].map((name) => ({ name, data: [null], type: 'DOUBLE' as const })),
      { name: 'source', data: ['sample'] },
    ];
    const collector = JSON.stringify({ currency: 'USD', first: day, last: day });
    const bytes = parquetWriteBuffer({ columnData, kvMetadata: [{ key: 'collector', value: collector }] });
    writeFileSync(join(folder, `portfolio/${symbol}.parquet`), new Uint8Array(bytes));
  }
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

  const quotes = join(folder, 'saved.json');
  const withQuotes = ['compare', '--market', folder, '--portfolio', portfolio, '--quotes', quotes];
  const quote = { last: 51, at: '2030-01-04T15:00:00Z', day: '2030-01-04', currency: 'USD' };
  const livePrice = line({ name: 'live.price', subject: 'ZQA', value: 51 });
  const stored = await database(figures);
  writeFileSync(quotes, JSON.stringify({ quotes: { SPY: quote, ZQA: { ...quote, day } } }));
  assert.deepEqual(run(livePrice, withQuotes), [1, '', 'Error: compare reading the quotes\n']);
  writeFileSync(quotes, JSON.stringify({ quotes: { SPY: quote, ZQA: quote } }));
  assert.deepEqual(run(good.join('\n'), withQuotes), [1, '', 'Error: compare standard input\n']);
  assert.deepEqual(await database(figures), stored);
  const result = JSON.parse(String(run(livePrice, withQuotes)[1]));
  assert.deepEqual([result.day, result.compared, result.same], [20300104, 1, 1]);
  assert.ok((await database(figures)).slice(stored.length).every(({ name }) => String(name).startsWith('live.')));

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
});
