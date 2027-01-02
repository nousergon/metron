import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import { parsers } from '../src/store/db.ts';
import { takeIn } from '../src/store/take-in.ts';
import { upgrade } from '../src/store/upgrade.ts';

const account = { id: 'ZQACCOUNT', portfolio: 'ZQPORTFOLIO', name: 'ZQ Private Name', taxType: 'taxable' };
const position = { symbol: 'ZQAA', quantity: 2, cost: 20, currency: 'USD' };
const open = { ...position, acquired: null };
const sold = { ...open, key: 'open:0', closed: '2030-01-04', proceeds: 98562.31 };
const deposit = { key: 'ZQT1', date: '2030-01-03', kind: 'deposit', amount: 98562.31 };
const empty = { complete: true, rows: [] };
const incomplete = { ...empty, complete: false };
const statement = {
  type: 'statement',
  source: 'file',
  day: '2030-01-31',
  account,
  holdings: { complete: true, rows: [{ ...position, value: 25 }] },
  openLots: { complete: true, rows: [open] },
  cash: [{ currency: 'USD', amount: 100 }],
  transactions: [deposit],
  closedLots: [sold],
};
const evening = {
  type: 'evening',
  account: account.id,
  day: '2030-01-30',
  value: 25,
  cost: 20,
  cash: 100,
  shares: { ZQAA: 2 },
};

function lines(...rows: unknown[]) {
  return `${rows.map((row) => JSON.stringify(row)).join('\r\n')}\r\n`;
}

async function database(t: TestContext) {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  return db;
}

function equal(actual: unknown, expected: unknown, diagnostic: string) {
  if (!isDeepStrictEqual(actual, expected)) assert.fail(diagnostic);
}

async function snapshot(db: PGlite) {
  return Promise.all(
    ['account', 'statement', 'holding', 'lot', '"transaction"', 'evening'].map(
      async (table) => (await db.query(`select * from ${table} order by 1, 2`)).rows,
    ),
  );
}

test('replaying statements and evenings does not change the stored rows', async (t) => {
  const db = await database(t);
  const input = lines(evening, statement);
  equal(
    await takeIn(db, input),
    { accounts: 1, transactions: 1, lots: 1, renamed: 0, evenings: 1, costs: 0, differed: 0, incomplete: 0 },
    'first run counts',
  );
  const before = await snapshot(db);
  equal(
    await takeIn(db, input),
    { accounts: 1, transactions: 0, lots: 0, renamed: 0, evenings: 0, costs: 0, differed: 0, incomplete: 0 },
    'replay counts',
  );
  equal(await snapshot(db), before, 'replay changed stored rows');
});

test('incomplete snapshots keep their previous rows and days; complete empty snapshots clear them', async (t) => {
  const db = await database(t);
  await takeIn(db, lines(statement));
  const holdings = (await db.query('select * from holding')).rows;
  const openLots = (await db.query('select * from lot where closed is null')).rows;
  const partial = { ...statement, day: '2030-02-01', holdings: incomplete, openLots: incomplete, cash: null };
  assert.equal((await takeIn(db, lines(partial))).incomplete, 1);
  equal((await db.query('select * from holding')).rows, holdings, 'incomplete holdings replaced previous rows');
  equal(
    (await db.query('select * from lot where closed is null')).rows,
    openLots,
    'incomplete lots replaced previous rows',
  );
  const stored = () => db.query('select holdings_day, lots_day, holdings_complete, lots_complete, cash from statement');
  equal(
    (await stored()).rows,
    [
      {
        holdings_day: statement.day,
        lots_day: statement.day,
        holdings_complete: false,
        lots_complete: false,
        cash: null,
      },
    ],
    'incomplete statement flags, snapshot days or unknown cash',
  );
  assert.equal((await takeIn(db, lines({ ...partial, holdings: empty, openLots: empty }))).incomplete, 0);
  assert.equal((await db.query('select * from holding')).rows.length, 0);
  assert.equal((await db.query('select * from lot where closed is null')).rows.length, 0);
  assert.equal((await db.query('select * from lot where closed is not null')).rows.length, 1);
  equal(
    (await stored()).rows,
    [{ holdings_day: partial.day, lots_day: partial.day, holdings_complete: true, lots_complete: true, cash: null }],
    'empty complete snapshots must advance their days',
  );
});

test('a wrong middle line, including an older statement with an unknown source, rolls back the run', async (t) => {
  const db = await database(t);
  await takeIn(db, lines(statement));
  const before = await snapshot(db);
  const update = { ...statement, day: '2030-02-01', holdings: empty, openLots: empty };
  for (const wrong of ['{', '  ', JSON.stringify({ ...statement, day: '2030-01-01', source: 'ZQBROKER' })]) {
    await assert.rejects(takeIn(db, `${lines(update)}${wrong}\n${lines(evening)}`), /take-in line 2$/);
    equal(await snapshot(db), before, 'bad middle line changed stored rows');
  }
  await assert.rejects(takeIn(db, ''), /take-in empty input$/);
});

test('an own evening is not replaced and a missing evening is brought only once', async (t) => {
  const db = await database(t);
  await takeIn(db, lines(statement));
  await db.query("insert into evening (account, day, origin) select id, '2030-01-30', 'own' from account");
  const input = lines(evening, { ...evening, day: '2030-01-29' });
  assert.equal((await takeIn(db, input)).evenings, 1);
  assert.equal((await takeIn(db, input)).evenings, 0);
  equal(
    (await db.query('select origin, value, shares from evening order by day desc')).rows,
    [
      { origin: 'own', value: null, shares: null },
      { origin: 'brought', value: evening.value, shares: evening.shares },
    ],
    'evening origin or values changed',
  );
});

test('the same account name in two portfolios does not merge the accounts', async (t) => {
  const db = await database(t);
  const second = { ...statement, account: { ...account, id: 'ZQSECOND', portfolio: 'ZQOTHER' } };
  assert.equal((await takeIn(db, lines(second, statement, second))).accounts, 2);
  equal(
    (await db.query('select id, name, portfolio from account order by id')).rows,
    [account, second.account].map(({ id, name, portfolio }) => ({ id, name, portfolio })),
    'portfolio accounts were merged',
  );
  assert.equal((await db.query('select * from holding')).rows.length, 2);
});

test('an older statement only adds missing history without moving the open lot or refreshing the receipt', async (t) => {
  const db = await database(t);
  await takeIn(db, lines({ ...statement, day: '2030-01-20', closedLots: [] }));
  await db.query("update statement set received_at = '2028-01-01'");
  await takeIn(db, lines(statement));
  equal(
    (await db.query("select received_at <> '2028-01-01' as refreshed from statement")).rows,
    [{ refreshed: true }],
    'newer statement did not refresh its receipt',
  );
  const before = (await snapshot(db)).slice(0, 3);
  const lots = (await db.query('select * from lot order by key')).rows;
  const older = {
    ...statement,
    day: '2030-01-25',
    account: { ...account, name: 'ZQ Old Name' },
    cash: null,
    holdings: empty,
    openLots: incomplete,
    transactions: [
      { ...deposit, amount: 7 },
      { ...deposit, key: 'ZQOLD' },
    ],
    closedLots: [
      { ...sold, proceeds: 7 },
      { ...sold, key: `sold:${sold.key}` },
    ],
  };
  equal(
    await takeIn(db, lines(older)),
    { accounts: 1, transactions: 1, lots: 1, renamed: 0, evenings: 0, costs: 0, differed: 2, incomplete: 0 },
    'older statement counts',
  );
  equal((await snapshot(db)).slice(0, 3), before, 'older statement changed the current snapshot');
  equal(
    (await db.query('select * from lot order by key')).rows.slice(0, 2),
    lots,
    'new sale moved an open lot or rewrote a sale',
  );
  equal(
    (await db.query('select amount, counted_on from "transaction" order by key')).rows,
    [
      { amount: deposit.amount, counted_on: null },
      { amount: deposit.amount, counted_on: deposit.date },
    ],
    'old transactions were overwritten or counted twice',
  );
});

const trade = { kind: 'buy', date: '2028-03-01', symbol: 'ZQA', quantity: 3, price: 20, currency: 'USD' };
/** A statement with such a trade and such a sold lot under each of the keys. */
const again = (keys: string[], changes: Partial<typeof trade> = {}) => ({
  ...statement,
  transactions: keys.map((key) => ({ ...trade, ...changes, key })),
  closedLots: keys.map((key) => ({ ...sold, key, proceeds: changes.price ?? trade.price })),
});
async function keys(db: PGlite) {
  const { rows } = await db.query<{ key: string }>('select key from "transaction" order by key');
  const lots = await db.query<{ key: string }>(
    'select substr(key, 6) as key from lot where closed is not null order by 1',
  );
  assert.deepEqual(lots.rows, rows);
  return rows.map(({ key }) => key).join('');
}

test('a trade or a sold lot that comes again under another key is stored twice, or a second equal one is lost', async (t) => {
  const db = await database(t);
  // Each step is two: one of the trades and one of the sold lots.
  const run = async (...statements: unknown[]) => {
    const { renamed, differed } = await takeIn(db, lines(...statements));
    return [await keys(db), renamed / 2, differed / 2];
  };
  await run(again(['a']));
  await db.query('update "transaction" set counted_on = \'2028-03-02\'');
  const before = (await db.query('select * from "transaction"')).rows;
  for (const _ of ['once', 'again']) assert.deepEqual(await run(again(['b'])), ['a', 1, 0]);
  assert.deepEqual((await db.query('select * from "transaction"')).rows, before);
  // A correction is one of the trade whose key it has. Both keys in one statement are two trades.
  assert.deepEqual(await run(again(['a'], { price: 21 })), ['a', 0, 1]);
  assert.deepEqual(await run(again(['a', 'b'])), ['ab', 0, 0]);
  assert.deepEqual(await run(again(['c', 'd'])), ['ab', 2, 0]);
  assert.deepEqual(await run(again(['d', 'c', 'e'])), ['abe', 2, 0]);
  // One key twice is one trade, and another price under a new key is another.
  assert.deepEqual(await run(again(['f', 'f'])), ['abe', 1, 0]);
  assert.deepEqual(await run(again(['f'], { price: 21 })), ['abef', 0, 0]);
});

test('the order of a statement, or the same input again, changes what is stored', async (t) => {
  // Two trades that say the same under any of these keys, and one of another price.
  const statements = [
    [again(['a']), again(['b', 'c'], { price: 21 })],
    [again(['b', 'd']), again(['c'], { price: 21 })],
    [again(['e', 'f', 'g']), again(['b'], { price: 21 })],
  ].map((parts) => ({
    ...statement,
    transactions: parts.flatMap(({ transactions }) => transactions),
    closedLots: parts.flatMap(({ closedLots }) => closedLots),
  }));
  const [first, second] = await Promise.all(
    [false, true].map(async (reversed) => {
      const db = await database(t);
      const input = lines(
        ...statements.map((one) => ({
          ...one,
          transactions: reversed ? one.transactions.toReversed() : one.transactions,
          closedLots: reversed ? one.closedLots.toReversed() : one.closedLots,
        })),
      );
      await takeIn(db, input);
      const before = (await snapshot(db)).slice(0, 5);
      const { transactions, lots } = await takeIn(db, input);
      assert.deepEqual([transactions, lots], [0, 0]);
      assert.deepEqual((await snapshot(db)).slice(0, 5), before);
      return before;
    }),
  );
  const dated = (tables: unknown) => JSON.stringify(tables).replaceAll(/"received_at":"[^"]*"/g, '');
  assert.equal(dated(first), dated(second));
});

test('an announcement does not end backdating; the first complete holdings do', async (t) => {
  const db = await database(t);
  const announced = {
    ...statement,
    day: '2029-01-01',
    holdings: incomplete,
    openLots: incomplete,
    cash: null,
    transactions: [],
    closedLots: [],
  };
  const history = Array.from({ length: 12 }, (_, i) => ({
    ...deposit,
    key: `ZQH${i}`,
    date: `2029-${String(i + 1).padStart(2, '0')}-15`,
  }));
  const first = { ...statement, transactions: history };
  const next = {
    ...statement,
    day: '2030-02-01',
    holdings: incomplete,
    transactions: [{ ...deposit, date: '2030-02-01' }],
  };
  await takeIn(db, lines(announced, first, next));
  equal(
    (await db.query('select counted_on from "transaction" order by date')).rows,
    [...history.map(({ date }) => ({ counted_on: date })), { counted_on: null }],
    'transactions were marked counted on the wrong side of the first complete snapshot',
  );
});

test('a transfer changing from missing to explicit unknown cost counts as different', async (t) => {
  const db = await database(t);
  const transfer = { key: 'ZQTRANSFER', date: deposit.date, kind: 'transfer-in', symbol: position.symbol, quantity: 1 };
  await takeIn(db, lines({ ...statement, transactions: [transfer] }));
  const before = await snapshot(db);
  const result = await takeIn(db, lines({ ...statement, transactions: [{ ...transfer, costPerShare: null }] }));
  assert.equal(result.differed, 1);
  assert.equal(result.transactions, 0);
  equal(await snapshot(db), before, 'differing transfer changed history');
});

test('an entered cost is stored twice, without its account, or with a cost or day that cannot be', async (t) => {
  const db = await database(t);
  const cost = { type: 'cost', account: account.id, symbol: 'ZQAA', date: '2030-01-05', acquired: '2029-12-03' };
  const stored = async () =>
    (await db.query<{ cost_per_share: number }>('select * from entered_cost')).rows.map((row) => row.cost_per_share);
  const enter = async (...prices: number[]) =>
    (await takeIn(db, lines(...prices.map((costPerShare) => ({ ...cost, costPerShare })), statement))).costs;
  assert.equal(await enter(7, 8), 1);
  assert.deepEqual(await stored(), [8]);
  assert.equal(await enter(8), 0);
  assert.equal(await enter(0), 1);
  for (const wrong of [
    { ...cost, costPerShare: -1 },
    { ...cost, costPerShare: 1, acquired: '2030-01-06' },
    { ...cost, costPerShare: 1, account: 'ZQNONE' },
  ]) {
    // A right line for the same transfer doesn't make up for the wrong one.
    const input = lines({ ...cost, costPerShare: 9 }, { ...evening, day: '2030-01-01' }, wrong, {
      ...cost,
      costPerShare: 9,
    });
    await assert.rejects(takeIn(db, input), {
      message: 'Error: take-in line 3',
    });
  }
  assert.deepEqual(await stored(), [0]);
  assert.equal((await db.query('select 1 from evening')).rows.length, 0);
});

test('the command does not print rejected input or database error details', () => {
  // Start the real entry point with PGlite replacing only the connection factory.
  const dbUrl = new URL('../src/store/db.ts', import.meta.url).href;
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const source = `import { PGlite } from ${JSON.stringify(import.meta.resolve('@electric-sql/pglite'))};
    export async function open(url) {
      if (url !== process.env.METRON_DATABASE_URL) throw new Error();
      const db = new PGlite();
      return { query: db.query.bind(db), end: () => db.close() };
    }`;
  const hook = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      if (url === ${JSON.stringify(dbUrl)}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} };
      return next(url, context);
    } });`;
  const run = (input: string) =>
    spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, entry, 'take-in'], {
      input,
      encoding: 'utf8',
      env: { ...process.env, METRON_DATABASE_URL: 'ZQTEST' },
    });
  const good = run(lines(statement));
  assert.equal(good.status, 0, 'command did not finish the valid import');
  assert.ok(
    good.stdout ===
      `${JSON.stringify({ accounts: 1, transactions: 1, lots: 1, renamed: 0, evenings: 0, costs: 0, differed: 0, incomplete: 0 })}\n` &&
      !good.stderr,
    'success must print only counts',
  );
  const broker = 'ZQBROKERANSWER';
  for (const bad of [
    run(lines({ ...statement, source: broker })),
    run(`${JSON.stringify(statement).slice(0, -1)}, ${broker}\n`),
  ]) {
    assert.equal(bad.status, 1);
    assert.ok(
      !bad.stdout && /^(SyntaxError|Error): take-in line 1\n$/.test(bad.stderr),
      'expected only a safe line diagnostic',
    );
    const printed = bad.stdout + bad.stderr;
    for (const value of [account.id, account.name, position.symbol, String(deposit.amount), broker]) {
      assert.ok(!printed.includes(value), 'the command printed a private input value');
    }
  }
});
