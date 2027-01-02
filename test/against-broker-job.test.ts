import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { everyAccount } from '../src/jobs/against-broker.ts';
import { type Db, parsers } from '../src/store/db.ts';
import { takeIn } from '../src/store/take-in.ts';
import { upgrade } from '../src/store/upgrade.ts';

const thursday = '2030-01-03';
const friday = '2030-01-04';

function prices(folder: string, symbol: string, closes: number[]) {
  const columnData = [
    { name: 'day', data: [thursday, friday] },
    { name: 'close', data: closes, type: 'DOUBLE' as const },
    ...['dividend', 'split', 'spin_off'].map((name) => ({ name, data: [null, null], type: 'DOUBLE' as const })),
    { name: 'source', data: ['sample', 'sample'] },
  ];
  const collector = JSON.stringify({ currency: 'USD', first: thursday, last: friday });
  const bytes = parquetWriteBuffer({ columnData, kvMetadata: [{ key: 'collector', value: collector }] });
  writeFileSync(join(folder, `portfolio/${symbol}.parquet`), new Uint8Array(bytes));
}

function statement(
  id: string,
  portfolio: string,
  day: string,
  { held = 3, value = 60, complete = true, total = 60 } = {},
) {
  const at = { symbol: 'ZQA', currency: 'USD' };
  return JSON.stringify({
    type: 'statement',
    source: 'file',
    day,
    account: { id, portfolio, name: `${id} Private Name`, taxType: null },
    holdings: { complete, rows: complete ? [{ ...at, quantity: held, cost: 30, value }] : [] },
    cash: [],
    total: { currency: 'USD', amount: total },
    transactions: [{ ...at, key: 'ZQT1', date: '2029-12-03', kind: 'buy', quantity: 3, price: 10 }],
    openLots: { complete: false, rows: [] },
    closedLots: [],
  });
}

test('an account is compared with the closes of another day, is not counted, or is printed', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'against-broker-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'portfolio'));
  prices(folder, 'SPY', [50, 50]);
  prices(folder, 'ZQA', [20, 30]);

  const resolve = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  function run(input: string[], market = folder) {
    // The real entry point, with PGlite in place of the connection. It refuses whatever writes.
    const source = `import { PGlite } from ${JSON.stringify(import.meta.resolve('@electric-sql/pglite'))};
      import { takeIn } from ${resolve('../src/store/take-in.ts')};
      import { upgrade } from ${resolve('../src/store/upgrade.ts')};
      import { parsers } from ${resolve('../src/store/db.ts?real')};
      export async function open() {
        const db = new PGlite({ parsers });
        await upgrade(db);
        for (const one of ${JSON.stringify(input)}) await takeIn(db, one);
        await db.exec('set default_transaction_read_only = on');
        return { query: db.query.bind(db), end: () => db.close() };
      }`;
    const hook = `import { registerHooks } from 'node:module';
      registerHooks({ load(url, context, next) {
        if (url === ${resolve('../src/store/db.ts')}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} };
        return next(url, context);
      } });`;
    const args = ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, entry, 'against-broker'];
    const { status, stdout, stderr } = spawnSync(process.execPath, [...args, '--market', market], {
      encoding: 'utf8',
      env: { ...process.env, METRON_DATABASE_URL: 'ZQTEST' },
    });
    assert.doesNotMatch(stdout + stderr, /ZQ|Private|60|90/);
    return [status, stdout, stderr];
  }

  const two = [
    statement('ZQ1', 'ZQMAIN', thursday),
    statement('ZQ2', 'ZQOTHER', friday, { held: 4, value: 120, total: 150 }),
  ];
  const counts = {
    accounts: 2,
    leftOut: 0,
    shares: { same: 1, different: 1, unknown: 0 },
    values: { same: 2, different: 0, unknown: 0 },
    costs: { same: 1, different: 0, unknown: 1 },
    totals: { same: 1, different: 1, unknown: 0 },
  };
  assert.deepEqual(run(two), [0, `${JSON.stringify(counts)}\n`, '']);
  // The third account had a full list once, and its newest one is incomplete.
  const third = [thursday, friday].map((day) => statement('ZQ3', 'ZQMAIN', day, { complete: day === thursday }));
  assert.deepEqual(run([...two, ...third]), [0, `${JSON.stringify({ ...counts, leftOut: 1 })}\n`, '']);

  assert.deepEqual(run(two, join(folder, 'none')), [1, '', 'Error: against-broker reading the market\n']);
  assert.deepEqual(run([]), [1, '', 'Error: against-broker reading the portfolios\n']);
});

test('an account that moves to another portfolio meanwhile is counted twice or not at all', async (t) => {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  await takeIn(db, statement('ZQ1', 'ZQMAIN', thursday));
  await takeIn(db, statement('ZQ2', 'ZQOTHER', thursday));
  const locked = async () => (await db.query("select from pg_locks where locktype = 'advisory'")).rows.length > 0;
  const reads: boolean[] = [];
  const query: Db['query'] = async (text, values) => {
    if (/from account/.test(text)) reads.push(await locked());
    return db.query(text, values);
  };
  assert.equal((await everyAccount({ query })).length, 2);
  assert.ok(reads.length > 2 && reads.every(Boolean), 'the lock of take-in is not held for all reads');
  assert.equal(await locked(), false);
});
