import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { countAgainstBroker } from '../src/jobs/against-broker.ts';
import { parsers } from '../src/store/db.ts';
import { upgrade } from '../src/store/upgrade.ts';
import { reading } from './command.ts';

const thursday = '2030-01-03';
const friday = '2030-01-04';

function market(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'against-broker-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'portfolio'));
  for (const symbol of ['SPY', 'ZQA']) {
    const columnData = [
      { name: 'day', data: [thursday, friday] },
      { name: 'close', data: [20, 30], type: 'DOUBLE' as const },
      ...['dividend', 'split', 'spin_off'].map((name) => ({ name, data: [null, null], type: 'DOUBLE' as const })),
      { name: 'source', data: ['sample', 'sample'] },
    ];
    const collector = JSON.stringify({ currency: 'USD', first: thursday, last: friday });
    const bytes = parquetWriteBuffer({ columnData, kvMetadata: [{ key: 'collector', value: collector }] });
    writeFileSync(join(folder, `portfolio/${symbol}.parquet`), new Uint8Array(bytes));
  }
  return folder;
}

test('an import moves an account between two portfolios while they are read, and it counts twice', async (t) => {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  await db.query("insert into account (id, portfolio, name, source) values ('ZQ1', 'ZQMAIN', 'ZQ One', 'file')");
  const locked = async () => (await db.query("select from pg_locks where locktype = 'advisory'")).rows.length > 0;
  const held: boolean[] = [];
  const counted = countAgainstBroker(
    {
      async query(text, values) {
        if (!text.includes('advisory')) held.push(await locked());
        return db.query(text, values);
      },
    },
    market(t),
  );
  assert.deepEqual(await counted.then(({ accounts, leftOut }) => [accounts, leftOut]), [0, 1]);
  assert.ok(held.length > 1 && held.every(Boolean));
  assert.equal(await locked(), false);
});

test('an account is compared with the closes of another day, left out without a word, or named in the log', (t) => {
  const folder = market(t);
  const held = (symbol: string, quantity: number, value: number | null) => {
    return { symbol, quantity, cost: 40, currency: 'USD', value };
  };
  const statement = (id: string, day: string, rows: ReturnType<typeof held>[], complete = true) => ({
    type: 'statement',
    source: 'file',
    day,
    account: { id, portfolio: `${id} portfolio`, name: 'ZQ Private Name', taxType: null },
    holdings: { complete, rows },
    cash: null,
    transactions: rows.map(({ symbol }) => ({
      ...{ key: `${id} ${symbol}`, date: '2030-01-02', kind: 'buy', symbol, quantity: 3, price: 10, currency: 'USD' },
    })),
    openLots: { complete: false, rows: [] },
    closedLots: [],
  });
  const run = reading('against-broker', [
    statement('ZQ1', thursday, [held('ZQA', 3, 60), held('ZQ/BOND', 3, 70)]),
    statement('ZQ2', friday, [held('ZQA', 4, 120)]),
    statement('ZQ3', thursday, [held('ZQA', 5, 7)]),
    statement('ZQ3', friday, [], false),
  ]);
  const counts = {
    accounts: 2,
    leftOut: 1,
    shares: { same: 2, different: 1, unknown: 0 },
    values: { same: 2, different: 0, unknown: 1 },
  };
  // The whole output, so it has no account, symbol or amount.
  const printed = { status: 0, stdout: `${JSON.stringify(counts)}\n`, stderr: '' };
  assert.deepEqual(run('--market', folder), printed);

  const failure = (at: string) => ({ status: 1, stdout: '', stderr: `Error: against-broker ${at}\n` });
  assert.deepEqual(run('--market', join(folder, 'portfolio')), failure('comparing'));
  assert.deepEqual(run('--market', folder, '--portfolio', 'ZQ1'), failure('arguments'));
  assert.deepEqual(reading('against-broker', [])('--market', folder), failure('comparing'));
});
