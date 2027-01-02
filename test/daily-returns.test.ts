import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { choose } from '../src/core/choice.ts';
import { dailyReturns } from '../src/core/daily-returns.ts';
import { sample } from '../src/data/sample.ts';
import { calculate } from '../src/features/performance/calculate.ts';

type Portfolio = Parameters<typeof choose>[0];

/** An account whose evenings have these values from March 1 on. `null` is one of unknown value and "-" none at all. */
function evenings(...values: (number | null | '-')[]) {
  return values.flatMap((holdings, i) =>
    holdings === '-'
      ? []
      : [{ day: `2028-03-0${i + 1}`, holdings, cash: { USD: 0 }, shares: holdings === null ? null : { ZQA: 1 } }],
  );
}

function returns(accounts: Portfolio['accounts'], transactions: Portfolio['transactions'] = []) {
  const taxTypes = Object.fromEntries(Object.keys(accounts).map((name) => [name, null]));
  const portfolio = { ...sample.portfolio, holdings: [], accounts, taxTypes, transactions };
  return dailyReturns(
    choose(portfolio, []),
    ['02-29', '03-01', '03-02', '03-03', '03-04', '03-05'].map((day) => `2028-${day}`),
  );
}

test('a deposit counts as a return, or the reader does not know the list', () => {
  const [first, second] = evenings(50, 50);
  assert.ok(first && second);
  const deposit = { account: 'ZQ1', kind: 'deposit', date: second.day, amount: 5, currency: 'USD' } as const;
  const { list, counts } = returns({ ZQ1: [first, { ...second, holdings: 55, cash: { USD: 5 } }] }, [deposit]);
  const row = { start: first.day, end: second.day, return: 60 / 55 - 1, estimated: false };
  assert.deepEqual(list, { schema_version: 'metron_personal_returns.v1', returns: [row] });
  assert.deepEqual(counts, { returns: 1, unknown: 0 });
});

test('a day without a known return is a zero, hides in the return of several days, or is a loss that the reader refuses', () => {
  const last = [{ start: '2028-03-03', end: '2028-03-04', return: 0.5, estimated: false }];
  const cases: Portfolio['accounts'][] = [
    { ZQ1: evenings(10, null, 20, 30) },
    { ZQ1: evenings(10, '-', 20, 30) },
    { ZQ1: evenings(10, 0, 20, 30) },
    { ZQ1: evenings(10, -5, 20, 30) },
    { ZQ1: evenings(10, 10, 20, 30), ZQ2: evenings(10, '-', 20, 30) },
    { ZQ1: evenings(10, 10, 20, 30).map((one, i) => (i === 1 ? { ...one, cash: null } : one)) },
  ];
  for (const accounts of cases) {
    const { list, counts } = returns(accounts);
    assert.deepEqual(list.returns, last);
    assert.deepEqual(counts, { returns: 1, unknown: 2 });
  }
});

test('the list has other returns than the performance page, or an order that its reader refuses', () => {
  const choice = choose(sample.portfolio, []);
  const { list } = dailyReturns(
    choice,
    (sample.market.indexHistory ?? []).map(({ day }) => day),
  );
  const page = new Map(calculate({ ...sample, ...choice }).evenings.map(({ day, change }) => [day, change?.return]));
  let compared = 0;
  for (const [i, one] of list.returns.entries()) {
    assert.ok(one.end > one.start && one.start >= (list.returns[i - 1]?.end ?? '') && one.return > -1);
    if (page.get(one.end) == null) continue;
    assert.equal(one.return, page.get(one.end));
    compared += 1;
  }
  assert.ok(compared > 9);
});

test('the command takes an evening after the last close, writes, or prints a list without a return', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'daily-returns-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'portfolio'));
  const [first, second, later] = evenings(50, 60, 90).map((one) => one.day);
  const days = [first, second];
  const columnData = [
    { name: 'day', data: days },
    { name: 'close', data: [90, 91], type: 'DOUBLE' as const },
    ...['dividend', 'split', 'spin_off'].map((name) => ({ name, data: [null, null], type: 'DOUBLE' as const })),
    { name: 'source', data: ['sample', 'sample'] },
  ];
  const kvMetadata = [{ key: 'collector', value: JSON.stringify({ currency: 'USD', first, last: second }) }];
  writeFileSync(join(folder, 'portfolio/SPY.parquet'), new Uint8Array(parquetWriteBuffer({ columnData, kvMetadata })));
  const statement = (id: string) => ({
    type: 'statement',
    source: 'file',
    day: second,
    account: { id, portfolio: id, name: 'ZQ Private Name', taxType: null },
    holdings: { complete: true, rows: [] },
    openLots: { complete: false, rows: [] },
    cash: null,
    transactions: [],
    closedLots: [],
  });
  const evening = (day: string | undefined, value: number) => {
    return { type: 'evening', account: 'ZQMAIN', day, value, cost: null, cash: 0, shares: { ZQA: 1 } };
  };
  const input = [
    ...['ZQMAIN', 'ZQNEW'].map(statement),
    ...[evening(first, 50), evening(second, 60), evening(later, 90)],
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
  const returned = JSON.stringify([{ start: first, end: second, return: 60 / 50 - 1, estimated: false }]);
  assert.deepEqual(run('--market', folder, '--portfolio', 'ZQMAIN'), {
    status: 0,
    stdout: `{"schema_version":"metron_personal_returns.v1","returns":${returned}}\n`,
    stderr: '{"returns":1,"unknown":0}\n',
  });
  const failure = (at: string) => ({ status: 1, stdout: '', stderr: `Error: daily-returns ${at}\n` });
  assert.deepEqual(run('--market', folder, '--portfolio', 'ZQNEW'), failure('finding a known return'));
  assert.deepEqual(run('--portfolio', 'ZQMAIN'), failure('arguments'));
});
