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
  covers: { from: '2029-01-01', to: '2030-01-31' },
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
    { accounts: 1, transactions: 1, lots: 1, evenings: 1, costs: 0, differed: 0, incomplete: 0 },
    'first run counts',
  );
  const before = await snapshot(db);
  equal(
    await takeIn(db, input),
    { accounts: 1, transactions: 0, lots: 0, evenings: 0, costs: 0, differed: 0, incomplete: 0 },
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
  assert.equal((await takeIn(db, lines({ ...partial, holdings: empty, openLots: empty }))).incomplete, 1);
  assert.equal((await db.query('select * from holding')).rows.length, 0);
  assert.equal((await db.query('select * from lot where closed is null')).rows.length, 0);
  assert.equal((await db.query('select * from lot where closed is not null')).rows.length, 1);
  equal(
    (await stored()).rows,
    [{ holdings_day: partial.day, lots_day: partial.day, holdings_complete: true, lots_complete: true, cash: null }],
    'empty complete snapshots must advance their days',
  );
});

test('a later statement of the same day that lacks a part erases it, or mixes the parts of two statements', async (t) => {
  const db = await database(t);
  await takeIn(db, lines(statement));
  const before = (await snapshot(db)).slice(0, 4);
  const other = { complete: true, rows: [{ ...position, quantity: 3, value: 35 }] };
  for (const lacking of [{ cash: null }, { openLots: incomplete }, { holdings: incomplete, cash: [] }]) {
    const later = { ...statement, holdings: other, ...lacking };
    assert.equal((await takeIn(db, lines(later))).incomplete, 0);
    equal((await snapshot(db)).slice(0, 4), before, 'a part of the statement changed');
  }
  await takeIn(db, lines({ ...statement, holdings: other }));
  assert.deepEqual((await db.query('select quantity from holding')).rows, [{ quantity: 3 }]);
});

test('an account counts as complete though the cash or another part of what is stored is unknown', async (t) => {
  const db = await database(t);
  for (const lacking of [{ cash: null }, { openLots: incomplete }, { holdings: incomplete }]) {
    const first = { ...statement, account: { ...account, id: `ZQ-${Object.keys(lacking)}` }, ...lacking };
    assert.equal((await takeIn(db, lines(first))).incomplete, 1);
    // It has what the first lacks and lacks what the first has, so the first stays.
    const other = 'cash' in lacking ? { openLots: incomplete } : { cash: null };
    assert.equal((await takeIn(db, lines({ ...first, ...statement, account: first.account, ...other }))).incomplete, 1);
    assert.equal((await takeIn(db, lines({ ...statement, account: first.account }))).incomplete, 0);
  }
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

const days = (from: string, to: string) => ({ covers: { from, to } });
const buy = { key: 'a', date: '2030-01-10', kind: 'buy', symbol: 'ZQAA', quantity: 3, price: 20, currency: 'USD' };
const bought = async (db: PGlite) =>
  (
    await db.query<Record<string, unknown>>(
      'select date, quantity, price, counted_on from "transaction" order by date, price desc, counted_on',
    )
  ).rows;

test('an older statement replaces what a newer one covers, or its own days stay empty', async (t) => {
  const db = await database(t);
  const newer = { ...statement, ...days('2030-01-03', '2030-01-31') };
  await takeIn(db, lines(newer));
  await db.query("update statement set received_at = '2028-01-01'");
  const before = await snapshot(db);
  const older = {
    ...statement,
    day: '2030-01-25',
    account: { ...account, name: 'ZQ Old Name' },
    holdings: empty,
    openLots: empty,
    ...days('2029-12-01', '2030-01-25'),
    transactions: [
      { ...deposit, amount: 7 },
      { ...deposit, key: 'ZQT2', date: '2029-12-05' },
    ],
    closedLots: [
      { ...sold, proceeds: 7 },
      { ...sold, key: 'open:1', closed: '2029-12-04' },
    ],
  };
  const counts = { accounts: 1, transactions: 1, lots: 1, evenings: 0, costs: 0, differed: 0, incomplete: 0 };
  equal(await takeIn(db, lines(older)), counts, 'older statement counts');
  const after = await snapshot(db);
  equal(after[0], before[0], 'older statement changed the account');
  equal(after[2], before[2], 'older statement changed the holdings');
  const stored = (await db.query('select date, amount, counted_on from "transaction" order by date')).rows;
  // Both were there before the first holdings, so they count on their own days.
  equal(
    stored,
    ['2029-12-05', deposit.date].map((date) => ({ date, amount: deposit.amount, counted_on: date })),
    'history of the older statement',
  );
  equal(await takeIn(db, lines(older)), { ...counts, transactions: 0, lots: 0 }, 'older statement twice');
  equal(await snapshot(db), after, 'an older statement came twice');
  await takeIn(db, lines({ ...newer, day: '2030-02-01', transactions: [], closedLots: [] }));
  assert.equal((await db.query('select 1 from "transaction"')).rows.length, 1);
  assert.equal((await db.query('select 1 from lot where closed is not null')).rows.length, 1);
});

test('trades get other names and are stored twice, or one of two equal trades is lost', async (t) => {
  const db = await database(t);
  const take = async (...transactions: object[]) => {
    const { transactions: added, differed } = await takeIn(db, lines({ ...statement, transactions }));
    return [added, differed, (await bought(db)).length];
  };
  assert.deepEqual(await take(buy, { ...buy, key: 'b' }), [2, 0, 2]);
  assert.deepEqual(await take({ ...buy, key: 'c' }, { ...buy, key: 'd' }), [0, 0, 2]);
  // One that arrives late takes the name of another.
  assert.deepEqual(await take({ ...buy, price: 30 }, { ...buy, key: 'b' }, { ...buy, key: 'e' }), [1, 0, 3]);
  assert.deepEqual(await take(buy), [0, 2, 1]);
});

test('a late trade counts on the day of its date, or a correction moves it to another evening', async (t) => {
  const db = await database(t);
  const take = (...transactions: object[]) => takeIn(db, lines({ ...statement, transactions }));
  const counted = async () => (await bought(db)).map((row) => [row.quantity, row.price, row.counted_on]);
  await take(buy);
  assert.deepEqual(await counted(), [[3, 20, buy.date]]);
  await db.query("insert into evening (account, day, origin) select id, '2030-01-12', 'own' from account");
  // No evening has the late one yet.
  await take({ ...buy, key: 'b' }, buy);
  assert.deepEqual(await counted(), [
    [3, 20, buy.date],
    [3, 20, null],
  ]);
  await db.query(`update "transaction" set counted_on = '2030-01-15' where counted_on is null`);
  await take({ ...buy, price: 21 }, { ...buy, key: 'b' });
  assert.deepEqual(await counted(), [
    [3, 21, '2030-01-15'],
    [3, 20, buy.date],
  ]);
  // Each of two corrected ones keeps its own evening, and a late one beside them has none.
  await take({ ...buy, key: 'c', quantity: 9 }, { ...buy, price: 22 }, { ...buy, key: 'b', price: 19 });
  assert.deepEqual(await counted(), [
    [3, 22, '2030-01-15'],
    [9, 20, null],
    [3, 19, buy.date],
  ]);
});

test('of two equal trades the one that no evening has yet stays when one is gone', async (t) => {
  const db = await database(t);
  const take = (...transactions: object[]) => takeIn(db, lines({ ...statement, transactions }));
  await take(buy, { ...buy, key: 'b' });
  await db.query(`update "transaction" set counted_on = null where key = 'a'`);
  await take(buy);
  assert.deepEqual(
    (await bought(db)).map((row) => row.counted_on),
    [buy.date],
  );
});

test('a fee and its correction of another month exchange their evenings', async (t) => {
  const db = await database(t);
  const fee = { key: 'a', date: '2030-01-10', kind: 'fee', amount: 5, currency: 'USD' };
  const correction = { ...fee, key: 'b', amount: 7, listed: '2030-02-10' };
  const take = (...transactions: object[]) =>
    takeIn(db, lines({ ...statement, day: '2030-02-28', ...days('2030-01-01', '2030-02-28'), transactions }));
  await take(fee, correction);
  await db.query(`update "transaction" set counted_on = '2030-02-10' where amount = 7`);
  assert.equal((await take({ ...correction, amount: 5 })).differed, 2);
  const stored = (await db.query('select amount, counted_on from "transaction"')).rows;
  assert.deepEqual(stored, [{ amount: 5, counted_on: '2030-02-10' }]);
});

test('what an earlier release stored is lost to an older report, comes twice, or a late trade has no evening to wait for', async (t) => {
  const db = await database(t);
  const fee = { key: 'a', date: '2030-01-10', kind: 'fee', amount: 5, currency: 'USD' };
  const first = { ...fee, key: 'first', date: '2030-01-02' };
  const last = { ...fee, key: 'last', date: '2030-01-30' };
  await takeIn(db, lines({ ...statement, transactions: [first, fee, last] }));
  await db.exec(`update "transaction" set listed = null; update lot set listed = null; update statement set history = '{}';
    insert into evening (account, day, origin) select id, '2030-01-31', 'own' from account`);
  const stored = async () =>
    (
      await db.query<{ key: string; counted_on: string }>('select key, counted_on from "transaction" order by key')
    ).rows.map(({ key, counted_on }) => [key, counted_on]);
  const before = await stored();
  await takeIn(db, lines({ ...statement, day: '2030-01-25', ...days('2030-01-02', '2030-01-25'), transactions: [] }));
  assert.deepEqual(await stored(), before);
  // The broker listed the fee in February, which only this answer says.
  const late = { ...fee, key: 'late', date: '2030-01-29', listed: '2030-02-03' };
  const february = { ...statement, day: '2030-02-28', ...days('2030-02-01', '2030-02-28'), closedLots: [] };
  await takeIn(db, lines({ ...february, transactions: [{ ...fee, listed: '2030-02-02' }, late] }));
  assert.deepEqual(await stored(), [...before, ['late', null]]);
});

test('the first report of an account counts its old trades on the next evening, or so does a gap that is filled', async (t) => {
  const db = await database(t);
  const part = (from: string, to: string, day = to) => ({
    ...statement,
    day,
    ...days(from, to),
    transactions: [{ ...buy, date: to }],
    closedLots: [],
  });
  // A report can have a statement for each of its days.
  await takeIn(db, lines(part('2030-01-01', '2030-01-02'), part('2030-01-03', '2030-01-04')));
  await db.query("insert into evening (account, day, origin) select id, '2030-01-04', 'own' from account");
  await takeIn(db, lines(part('2030-01-09', '2030-01-10')));
  await takeIn(db, lines(part('2030-01-05', '2030-01-08')));
  assert.deepEqual(
    (await bought(db)).map((row) => [row.date, row.counted_on]),
    [
      ['2030-01-02', '2030-01-02'],
      ['2030-01-04', '2030-01-04'],
      ['2030-01-08', '2030-01-08'],
      ['2030-01-10', null],
    ],
  );
});

test('an answer that may lack a transaction empties the history, or what it lists is believed', async (t) => {
  const db = await database(t);
  await takeIn(db, lines(statement));
  const before = (await snapshot(db)).slice(3, 5);
  const { covers: _, ...unsure } = { ...statement, transactions: [buy], closedLots: [] };
  assert.equal((await takeIn(db, lines(unsure))).transactions, 0);
  equal((await snapshot(db)).slice(3, 5), before, 'history changed');
  // One of its rows could not be read, and that can be the one that seems to be gone. What is there is still corrected.
  const partial = { ...statement, transactionsComplete: false, transactions: [buy], closedLots: [] };
  assert.equal((await takeIn(db, lines(partial))).differed, 0);
  assert.equal((await takeIn(db, lines({ ...partial, transactions: [{ ...buy, price: 21 }] }))).differed, 1);
  const kept = (
    await db.query<{ kind: string; price: number | null }>('select kind, price from "transaction" order by date')
  ).rows;
  assert.deepEqual(
    kept.map(({ kind, price }) => [kind, price]),
    [
      ['deposit', null],
      ['buy', 21],
    ],
  );
  assert.equal((await db.query('select 1 from lot where closed is not null')).rows.length, 1);
  for (const wrong of [days('2030-02-01', '2030-01-01'), days('2030-01-11', '2030-01-31')]) {
    await assert.rejects(takeIn(db, lines({ ...unsure, ...wrong })), /take-in line 1$/);
  }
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
      const db = new PGlite({ parsers: { 1082: (day) => day } });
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
      `${JSON.stringify({ accounts: 1, transactions: 1, lots: 1, evenings: 0, costs: 0, differed: 0, incomplete: 0 })}\n` &&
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
