import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import { parquetWriteBuffer } from 'hyparquet-writer';
import type { Statement } from '../src/data/statement.ts';
import { recordEvening } from '../src/jobs/evening.ts';
import { parsers } from '../src/store/db.ts';
import { takeIn } from '../src/store/take-in.ts';
import { upgrade } from '../src/store/upgrade.ts';

const thursday = '2030-01-03';
const friday = '2030-01-04';
const sunday = '2030-01-06';
const tuesday = '2030-01-08';
const account = { id: 'ZQACCOUNT', portfolio: 'ZQPORTFOLIO', name: 'ZQ Private Name', taxType: null };
const second = { ...account, id: 'ZQSECOND' };
const holding = { symbol: 'ZQAA', currency: 'SEK', quantity: 2, cost: 180, value: null };
const deposit = { key: 'ZQDEPOSIT', date: friday, kind: 'deposit', amount: 98562.31, currency: 'USD' };

function market(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'evening-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'portfolio'));
  mkdirSync(join(folder, 'rates'));
  return folder;
}

function parquet(folder: string, file: string, currency: string, days: string[], closes: number[]) {
  const absent = days.map(() => null);
  writeFileSync(
    join(folder, `${file}.parquet`),
    new Uint8Array(
      parquetWriteBuffer({
        columnData: [
          { name: 'day', data: days },
          { name: 'close', data: closes, type: 'DOUBLE' },
          { name: 'dividend', data: absent, type: 'DOUBLE' },
          { name: 'split', data: absent, type: 'DOUBLE' },
          { name: 'spin_off', data: absent, type: 'DOUBLE' },
          { name: 'source', data: days.map(() => 'sample') },
        ],
        kvMetadata: [{ key: 'collector', value: JSON.stringify({ currency, first: days[0], last: days.at(-1) }) }],
      }),
    ),
  );
}

function statement(
  who = account,
  holdings: Statement['holdings']['rows'] = [holding],
  transactions: (typeof deposit)[] = [],
  day = friday,
) {
  return JSON.stringify({
    type: 'statement',
    source: 'sample',
    day,
    account: who,
    holdings: { complete: true, rows: holdings },
    openLots: { complete: true, rows: [] },
    cash: [{ currency: holding.currency, amount: 50 }],
    transactions,
    closedLots: [],
  });
}

async function database(t: TestContext) {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  return db;
}

async function snapshot(db: PGlite) {
  return {
    evenings: (await db.query<{ day: string; value: number | null }>('select * from evening order by day, account'))
      .rows,
  };
}

function equal(actual: unknown, expected: unknown, diagnostic: string) {
  assert.ok(isDeepStrictEqual(actual, expected), diagnostic);
}

test('a Sunday run takes Friday closes and ignores later prices', async (t) => {
  const db = await database(t);
  await takeIn(db, statement());
  const folder = market(t);
  parquet(folder, 'portfolio/SPY', 'USD', [thursday, friday], [250, 252]);
  parquet(folder, `portfolio/${holding.symbol}`, holding.currency, [friday, tuesday], [100, 140]);
  parquet(folder, `rates/${holding.currency}`, 'USD', [friday, tuesday], [0.1, 0.2]);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(sunday) });

  equal(
    await recordEvening(db, folder),
    { day: 20300104, accounts: 1, withoutPrice: 0, completed: 0 },
    'wrong evening counts',
  );
  equal(
    await snapshot(db),
    {
      evenings: [
        {
          account: account.id,
          day: friday,
          value: 20,
          cost: 18,
          cash: 5,
          shares: { [holding.symbol]: 2 },
          without_price: [],
          only_dollars: false,
          origin: 'own',
        },
      ],
    },
    'wrong Friday valuation',
  );
});

test('reruns replace the current row, and never fill a missed evening', async (t) => {
  const db = await database(t);
  const brought = JSON.stringify({
    type: 'evening',
    account: account.id,
    day: thursday,
    value: 11,
    cost: null,
    cash: null,
    shares: null,
  });
  await takeIn(db, `${statement()}\n${brought}`);
  const folder = market(t);
  const benchmark = (days: string[]) =>
    parquet(
      folder,
      'portfolio/SPY',
      'USD',
      days,
      days.map(() => 250),
    );
  const prices = (closes: number[]) =>
    parquet(folder, `portfolio/${holding.symbol}`, holding.currency, [friday, tuesday], closes);
  benchmark([friday]);
  prices([100, 140]);
  parquet(folder, `rates/${holding.currency}`, 'USD', [friday, tuesday], [0.1, 0.1]);

  await recordEvening(db, folder);
  const first = await snapshot(db);
  await recordEvening(db, folder);
  equal(await snapshot(db), first, 'unchanged rerun changed stored data');
  prices([150, 140]);
  await recordEvening(db, folder);
  const replaced = await snapshot(db);
  equal(
    replaced.evenings.map((row) => row.value),
    [11, 30],
    'rerun did not replace only the current value',
  );

  benchmark([friday, '2030-01-07', tuesday]);
  await recordEvening(db, folder);
  const later = await snapshot(db);
  equal(
    later.evenings.map((row) => row.day),
    [thursday, friday, tuesday],
    'the missed evening was filled',
  );
  equal(later.evenings.slice(0, 2), replaced.evenings, 'an earlier evening changed');

  benchmark([friday]);
  await assert.rejects(recordEvening(db, folder), /evening checking recorded day$/);
  equal(await snapshot(db), later, 'an older market snapshot rewrote historical data');
});

test('later shares cannot replace an earlier evening', async (t) => {
  const db = await database(t);
  const folder = market(t);
  parquet(folder, 'portfolio/SPY', 'USD', [friday], [250]);
  parquet(folder, `portfolio/${holding.symbol}`, holding.currency, [friday], [100]);
  parquet(folder, `rates/${holding.currency}`, 'USD', [friday], [0.1]);
  await takeIn(db, statement());
  await recordEvening(db, folder);
  await takeIn(db, statement(account, [{ ...holding, quantity: 3 }], [deposit], tuesday));
  const before = await snapshot(db);
  await assert.rejects(recordEvening(db, folder), /evening reading account snapshots$/);
  equal(await snapshot(db), before, 'a later snapshot changed an earlier evening');
});

test('an evening with cash in another currency, or unknown cash, passes for one in dollars', async (t) => {
  const db = await database(t);
  const folder = market(t);
  parquet(folder, 'portfolio/SPY', 'USD', [friday], [250]);
  parquet(folder, 'rates/SEK', 'USD', [friday], [0.1]);
  const dollars = { currency: 'USD', amount: 5 };
  const noted = [];
  const krona = { currency: 'SEK', amount: 5 };
  for (const cash of [null, [dollars], [dollars, { ...krona, amount: 0 }], [], [krona]]) {
    await takeIn(db, JSON.stringify({ ...JSON.parse(statement(account, [])), cash }));
    await recordEvening(db, folder);
    const { rows } = await db.query<{ only_dollars: boolean | null }>('select only_dollars from evening');
    noted.push(rows[0]?.only_dollars);
  }
  assert.deepEqual(noted, [null, true, true, true, false]);
});

test('broker values cover missing closes only on the statement day', async (t) => {
  const db = await database(t);
  await takeIn(db, statement(account, [{ ...holding, value: 200 }]));
  const folder = market(t);
  parquet(folder, 'portfolio/SPY', 'USD', [friday], [250]);
  parquet(folder, `rates/${holding.currency}`, 'USD', [friday, tuesday], [0.1, 0.1]);
  const result = await recordEvening(db, folder);
  equal(result.withoutPrice, 0, 'the broker value was counted as missing');
  const before = await snapshot(db);
  equal(before.evenings[0]?.value, 20, 'the broker value was lost');
  parquet(folder, 'portfolio/SPY', 'USD', [friday, tuesday], [250, 252]);
  await assert.rejects(recordEvening(db, folder), /evening waiting for market closes$/);
  equal(await snapshot(db), before, 'an older broker value allowed a write');
});

test('more than half of holding rows missing the close leaves all accounts and transactions untouched', async (t) => {
  const db = await database(t);
  const missing = { ...holding, symbol: 'ZQBB' };
  await takeIn(db, `${statement(account, [holding, missing])}\n${statement(second, [missing])}`);
  await takeIn(db, statement(account, [holding, missing], [deposit]));
  const folder = market(t);
  parquet(folder, 'portfolio/SPY', 'USD', [friday], [250]);
  parquet(folder, `portfolio/${holding.symbol}`, holding.currency, [friday], [100]);
  parquet(folder, `portfolio/${missing.symbol}`, missing.currency, [thursday, tuesday], [120, 150]);
  parquet(folder, `rates/${holding.currency}`, 'USD', [friday], [0.1]);
  const before = await snapshot(db);
  await assert.rejects(recordEvening(db, folder), /evening waiting for market closes$/);
  equal(await snapshot(db), before, 'the unready collector caused a write');
  parquet(folder, `portfolio/${missing.symbol}`, missing.currency, [friday], [120]);
  equal(
    await recordEvening(db, folder),
    { day: 20300104, accounts: 2, withoutPrice: 0, completed: 0 },
    'collector retry did not finish',
  );
});

test('shared and missing symbols are each loaded once and unrelated histories are not read', async (t) => {
  const db = await database(t);
  const missing = { ...holding, symbol: 'ZQBB' };
  const spy = { ...holding, symbol: 'SPY', currency: 'USD' };
  await takeIn(db, `${statement(account, [spy, holding, missing])}\n${statement(second, [holding, missing])}`);
  const folder = market(t);
  parquet(folder, 'portfolio/SPY', 'USD', [friday], [250]);
  parquet(folder, `portfolio/${holding.symbol}`, holding.currency, [friday], [100]);
  parquet(folder, `rates/${holding.currency}`, 'USD', [friday], [0.1]);
  writeFileSync(join(folder, 'portfolio/ZQUNHELD.parquet'), 'not parquet');
  const stat = t.mock.method(fs, 'stat');
  equal(
    await recordEvening(db, folder),
    { day: 20300104, accounts: 2, withoutPrice: 2, completed: 0 },
    'incorrect coverage counts',
  );
  equal(
    stat.mock.calls.map(({ arguments: [path] }) => path).sort(),
    ['portfolio/SPY', `portfolio/${holding.symbol}`, `portfolio/${missing.symbol}`, `rates/${holding.currency}`]
      .map((file) => join(folder, `${file}.parquet`))
      .sort(),
    'market history was read twice or unrelated history was read',
  );
});

test('a price that comes late is added twice, at the rate of another day, or never', async (t) => {
  const db = await database(t);
  const usd = { ...holding, symbol: 'ZQUSD', currency: 'USD', quantity: 6 };
  const fund = { ...usd, symbol: 'ZQFUND', quantity: 5 };
  const bond = { ...usd, symbol: 'ZQ/BOND', quantity: 1 };
  const foreign = { ...holding, quantity: 10 };
  await takeIn(db, statement(account, [usd, { ...usd, symbol: 'ZQMORE', quantity: 0.5 }, fund, foreign]));
  await takeIn(db, statement(second, [usd, { ...usd, symbol: 'ZQMORE', quantity: 0.5 }, fund, bond]));
  const folder = market(t);
  const spy = (days: string[]) =>
    parquet(
      folder,
      'portfolio/SPY',
      'USD',
      days,
      days.map(() => 250),
    );
  spy([friday]);
  parquet(folder, 'portfolio/ZQUSD', 'USD', [friday, tuesday], [10, 10]);
  parquet(folder, 'portfolio/ZQMORE', 'USD', [friday, tuesday], [0.2, 0.2]);
  parquet(folder, 'portfolio/ZQFUND', 'USD', [thursday], [90]);
  parquet(folder, 'rates/SEK', 'USD', [friday, tuesday], [0.1, 0.2]);
  await db.query(
    `insert into evening (account, day, value, without_price, origin) values
      ($1, '2030-01-02', 7, '{ZQFUND}', 'brought'), ($1, '2029-12-03', 7, '{ZQFUND}', 'own')`,
    [account.id],
  );
  const { rows } = await db.query('select * from evening order by day');
  assert.deepEqual(await recordEvening(db, folder), { day: 20300104, accounts: 2, withoutPrice: 4, completed: 0 });
  // One is sold meanwhile: its currency is that of the trade.
  const sold = { key: 'ZQSOLD', date: tuesday, kind: 'sell', symbol: 'ZQFUND', quantity: 5, price: 5, currency: 'USD' };
  await takeIn(db, statement(account, [usd, foreign], [sold as never], tuesday));
  await takeIn(db, statement(second, [usd, fund, bond], [], tuesday));
  spy([friday, tuesday]);

  const evenings = async () =>
    (
      await db.query<{ value: number; without_price: string[] }>(
        'select value, without_price from evening where day = $1 order by account',
        [friday],
      )
    ).rows.map(({ value, without_price }) => [value, ...without_price]);
  const run = async () => {
    const { completed } = await recordEvening(db, folder);
    return [completed, ...(await evenings())];
  };
  const [before] = (await db.query<{ value: number }>('select value from evening where day = $1 limit 1', [friday]))
    .rows;
  assert.ok(Math.abs((before?.value ?? NaN) - 60.1) < 1e-9);
  const close = (day: string, at: number) => {
    parquet(folder, 'portfolio/ZQFUND', 'USD', [day, tuesday], [at, 9]);
  };
  close(thursday, 90);
  parquet(folder, 'portfolio/ZQAA', 'SEK', [tuesday], [30]);
  assert.deepEqual(await run(), [0, [60.1, 'ZQAA', 'ZQFUND'], [60.1, 'ZQ/BOND', 'ZQFUND']]);
  close(friday, 4);
  const one = [0, [80.1, 'ZQAA'], [80.1, 'ZQ/BOND']];
  assert.deepEqual(await run(), one);
  assert.deepEqual(await run(), one);
  parquet(folder, 'portfolio/ZQAA', 'USD', [friday, tuesday], [20, 30]);
  assert.deepEqual(await run(), one, 'a price in another currency counts');
  parquet(folder, 'portfolio/ZQAA', 'SEK', [friday, tuesday], [20, 30]);
  assert.deepEqual(await run(), [1, [100.1], [80.1, 'ZQ/BOND']]);
  assert.deepEqual(await run(), [0, [100.1], [80.1, 'ZQ/BOND']]);
  const kept = await db.query("select * from evening where day < '2030-01-04' order by day");
  assert.deepEqual(kept.rows, rows, 'a brought evening or one of long ago changed');
});

test('the broker’s value is added for other shares, from another day, or in place of a close', async (t) => {
  const db = await database(t);
  const folder = market(t);
  const spy = (...days: string[]) =>
    parquet(
      folder,
      'portfolio/SPY',
      'USD',
      days,
      days.map(() => 250),
    );
  spy(friday);
  parquet(folder, 'rates/SEK', 'USD', [friday, tuesday], [0.1, 0.2]);
  parquet(folder, 'portfolio/ZQUSD', 'USD', [friday, tuesday], [10, 10]);
  const priced = ['ZQUSD', 'ZQUSD2', 'ZQUSD3'].map((symbol) => ({ ...holding, symbol, currency: 'USD', quantity: 1 }));
  for (const { symbol } of priced) parquet(folder, `portfolio/${symbol}`, 'USD', [friday, tuesday], [10, 10]);
  const bond = { ...holding, symbol: 'ZQ/BOND', currency: 'USD', quantity: 5 };
  const foreign = { ...holding, quantity: 4 };
  await takeIn(db, statement(account, [...priced, bond, foreign], [], thursday));
  await recordEvening(db, folder);

  const report = (day: string, value: number | null, quantity = 4) =>
    takeIn(db, statement(account, [...priced, { ...bond, quantity, value }, { ...foreign, value: 80 }], [], day));
  const run = async () => {
    const { completed } = await recordEvening(db, folder);
    const [row] = (await db.query<{ value: number; without_price: string[] }>('select * from evening order by day'))
      .rows;
    return [completed, row?.value, ...(row?.without_price ?? [])];
  };
  spy(friday, tuesday);
  await report(thursday, 80);
  assert.deepEqual(await run(), [0, 30, 'ZQ/BOND', 'ZQAA']);
  const before = (await db.query('select * from evening order by day')).rows[0];
  await report(friday, null);
  assert.deepEqual(await run(), [0, 38, 'ZQ/BOND']);
  await report(friday, 80, 0);
  assert.deepEqual(await run(), [0, 38, 'ZQ/BOND']);
  await report(friday, 80);
  assert.deepEqual(await run(), [1, 138]);
  assert.deepEqual(await run(), [0, 138]);

  await db.query('update evening set value = $1, without_price = $2 where day = $3', [30, ['ZQ/BOND', 'ZQAA'], friday]);
  assert.deepEqual((await db.query('select * from evening order by day')).rows[0], before);
  parquet(folder, 'portfolio/ZQAA', 'SEK', [friday, tuesday], [19, 30]);
  assert.deepEqual(await run(), [1, 137.6], 'the broker’s value was taken although there is a close');
});

test('a failed write for the second account rolls back the first evening', async (t) => {
  const db = await database(t);
  await takeIn(db, `${statement()}\n${statement(second)}`);
  await db.query("alter table evening add check (account <> 'ZQSECOND')");
  const folder = market(t);
  parquet(folder, 'portfolio/SPY', 'USD', [friday], [250]);
  parquet(folder, `portfolio/${holding.symbol}`, holding.currency, [friday], [100]);
  parquet(folder, `rates/${holding.currency}`, 'USD', [friday], [0.1]);
  const before = await snapshot(db);
  await assert.rejects(recordEvening(db, folder), /evening writing evenings$/);
  equal(await snapshot(db), before, 'a failed write left a partial evening');
});

test('the command prints numeric metrics but not rejected broker or database details', (t) => {
  const folder = market(t);
  parquet(folder, 'portfolio/SPY', 'USD', [friday], [250]);
  parquet(folder, `portfolio/${holding.symbol}`, holding.currency, [friday], [100]);
  parquet(folder, `rates/${holding.currency}`, 'USD', [friday], [0.1]);
  const broker = 'ZQBROKERANSWER';
  // Run the real entry point with only its connection factory replaced by an in-process Postgres.
  const dbUrl = new URL('../src/store/db.ts', import.meta.url).href;
  const source = `import { PGlite } from ${JSON.stringify(import.meta.resolve('@electric-sql/pglite'))};
    import { parsers } from ${JSON.stringify(`${dbUrl}?parsers`)};
    import { upgrade } from ${JSON.stringify(new URL('../src/store/upgrade.ts', import.meta.url).href)};
    import { takeIn } from ${JSON.stringify(new URL('../src/store/take-in.ts', import.meta.url).href)};
    export async function open() {
      const db = new PGlite({ parsers });
      await upgrade(db);
      await takeIn(db, ${JSON.stringify(statement())});
      if (process.env.METRON_DATABASE_URL === 'ZQBAD') {
        await db.exec(\`create function reject_evening() returns trigger language plpgsql as $$
          begin raise exception '${broker} ${account.id} ${account.name} ${holding.symbol} ${deposit.amount}'; end;
          $$; create trigger reject_evening before insert on evening for each row execute function reject_evening();\`);
      }
      return { query: db.query.bind(db), end: () => db.close() };
    }`;
  const hook = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      if (url === ${JSON.stringify(dbUrl)}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} };
      return next(url, context);
    } });`;
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const run = (url: string) =>
    spawnSync(
      process.execPath,
      ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, entry, 'evening', '--market', folder],
      {
        encoding: 'utf8',
        env: { ...process.env, METRON_DATABASE_URL: url },
      },
    );
  const good = run('ZQGOOD');
  assert.equal(good.status, 0, 'the evening command failed');
  assert.ok(
    !good.stderr &&
      /^\{"day":20300104,"accounts":1,"withoutPrice":0,"completed":0,"milliseconds":\d+,"peakMb":\d+(\.\d+)?\}\n$/.test(
        good.stdout,
      ),
    'expected one line of numeric metrics',
  );
  const bad = run('ZQBAD');
  assert.equal(bad.status, 1, 'rejected data did not fail the command');
  const printed = bad.stdout + bad.stderr;
  for (const value of [broker, account.id, account.name, holding.symbol, String(deposit.amount)]) {
    assert.ok(!printed.includes(value), 'the command printed a private value');
  }
  assert.ok(!bad.stdout && bad.stderr === 'Error: evening writing evenings\n', 'expected only a safe step diagnostic');
});
