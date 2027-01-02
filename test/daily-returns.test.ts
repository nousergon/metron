import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { dailyReturns } from '../src/core/daily-returns.ts';
import { tradingDays } from '../src/core/trading-days.ts';
import type { Transaction } from '../src/core/transactions.ts';

// A Thursday, a Friday, and the Monday and Tuesday after them.
const days = ['2030-01-03', '2030-01-04', '2030-01-07', '2030-01-08'] as const;
const [thursday, friday, monday, tuesday] = days;
const at = (day: string, cash: number | null) => ({ day, holdings: 0, cash, shares: {} });
const moved = (kind: 'deposit' | 'fee', date: string): Transaction => ({
  account: 'ZQ1',
  currency: 'USD',
  kind,
  date,
  amount: 5,
});
const interest = (date: string, amount: number): Transaction => ({
  ...moved('deposit', date),
  kind: 'interest',
  amount,
});
const found = (transactions: Transaction[], ...evenings: ReturnType<typeof at>[]) =>
  dailyReturns({ evenings, transactions }, tradingDays(days));

test('a deposit counts as a return', () => {
  const evenings = [at(monday, 50), at(tuesday, 60)];
  assert.deepEqual(found([moved('deposit', tuesday), interest(tuesday, 5)], ...evenings), {
    returns: [{ start: monday, end: tuesday, return: 60 / 55 - 1, estimated: false }],
    unknown: 0,
  });
});

test('the return of several days stands there as that of one, or a missing day is not counted', () => {
  assert.deepEqual(found([], at(friday, 50), at(tuesday, 50)), { returns: [], unknown: 2 });
  // The evenings end before the market does.
  assert.equal(found([], at(thursday, 50), at(friday, 50)).unknown, 2);
  // What came on a Saturday belongs to Monday, also if that evening was recorded.
  const weekend = [at(friday, 50), at('2030-01-05', 60), at(monday, 60)];
  assert.deepEqual(found([interest('2030-01-05', 10)], ...weekend), {
    returns: [{ start: friday, end: monday, return: 60 / 50 - 1, estimated: false }],
    unknown: 1,
  });
});

test('an unknown value is a zero, or a loss of everything is a number that the reader refuses', () => {
  const unknown = found([], at(thursday, 50), at(friday, null), at(monday, 50), at(tuesday, 50));
  assert.deepEqual(unknown, {
    returns: [{ start: monday, end: tuesday, return: 0, estimated: false }],
    unknown: 2,
  });
  assert.deepEqual(found([moved('fee', tuesday)], at(monday, 5), at(tuesday, 0)), { returns: [], unknown: 1 });
  assert.deepEqual(found([]), { returns: [], unknown: 0 });
});

test('the command takes an evening after the last close, writes, or prints a list without a return', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'daily-returns-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'portfolio'));
  const [first, second, later] = [thursday, friday, monday];
  const columnData = [
    { name: 'day', data: [first, second] },
    { name: 'close', data: [90, 91], type: 'DOUBLE' as const },
    ...['dividend', 'split', 'spin_off'].map((name) => ({ name, data: [null, null], type: 'DOUBLE' as const })),
    { name: 'source', data: ['sample', 'sample'] },
  ];
  const kvMetadata = [{ key: 'collector', value: JSON.stringify({ currency: 'USD', first, last: second }) }];
  writeFileSync(join(folder, 'portfolio/SPY.parquet'), new Uint8Array(parquetWriteBuffer({ columnData, kvMetadata })));
  const statement = ([id, portfolio]: string[]) => ({
    type: 'statement',
    source: 'file',
    day: second,
    account: { id, portfolio, name: 'ZQ Private Name', taxType: null },
    holdings: { complete: true, rows: [] },
    openLots: { complete: false, rows: [] },
    cash: null,
    transactions: [],
    closedLots: [],
  });
  const evening = (day: string, value: number, account = 'ZQMAIN', cash: number | null = 0) => {
    return { type: 'evening', account, day, value, cost: null, cash, shares: { ZQA: 1 } };
  };
  const input = [
    ...[
      ['ZQMAIN', 'ZQMAIN'],
      ['ZQSECOND', 'ZQMAIN'],
      ['ZQNEW', 'ZQNEW'],
    ].map(statement),
    ...[evening(first, 50), evening(second, 60), evening(later, 90)],
    ...[evening(first, 50, 'ZQSECOND'), evening(second, 50, 'ZQSECOND')],
    ...[evening(first, 50, 'ZQNEW', null), evening(second, 50, 'ZQNEW', null)],
  ];
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  // Run the real entry point with only its connection replaced. It can't change anything.
  const source = `import { PGlite } from ${JSON.stringify(import.meta.resolve('@electric-sql/pglite'))};
    import { upgrade } from ${url('../src/store/upgrade.ts')};
    import { takeIn } from ${url('../src/store/take-in.ts')};
    import { parsers } from ${url('../src/store/db.ts?real')};
    export async function open() {
      const db = new PGlite({ parsers });
      await upgrade(db);
      await takeIn(db, ${JSON.stringify(input.map((one) => JSON.stringify(one)).join('\n'))});
      await db.exec('set default_transaction_read_only = on');
      return { query: db.query.bind(db), end: () => db.close() };
    }`;
  const hook = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      if (url === ${url('../src/store/db.ts')}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} };
      return next(url, context);
    } });`;
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const run = (...rest: string[]) => {
    const args = ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, entry, 'daily-returns', ...rest];
    const env = { ...process.env, METRON_DATABASE_URL: 'ZQTEST' };
    const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8', env });
    return { status, stdout, stderr };
  };
  const returned = JSON.stringify([{ start: first, end: second, return: 110 / 100 - 1, estimated: false }]);
  assert.deepEqual(run('--market', folder, '--portfolio', 'ZQMAIN'), {
    status: 0,
    stdout: `{"schema_version":"metron_personal_returns.v1","returns":${returned}}\n`,
    stderr: '{"returns":1,"unknown":0}\n',
  });
  assert.deepEqual(run('--market', folder, '--portfolio', 'ZQNEW'), {
    status: 1,
    stdout: '',
    stderr: '{"returns":0,"unknown":1}\n',
  });
  assert.deepEqual(run('--portfolio', 'ZQMAIN'), {
    status: 1,
    stdout: '',
    stderr: 'Error: daily-returns arguments\n',
  });
});
