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
    { accounts: 1, transactions: 1, lots: 1, evenings: 1, differed: 0, incomplete: 0, lotTrades: 0 },
    'first run counts',
  );
  const before = await snapshot(db);
  equal(
    await takeIn(db, input),
    { accounts: 1, transactions: 0, lots: 0, evenings: 0, differed: 0, incomplete: 0, lotTrades: 0 },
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
    { accounts: 1, transactions: 1, lots: 1, evenings: 0, differed: 2, incomplete: 0, lotTrades: 0 },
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

test('real fills replace lot trades once, keeping counted days and leaving other symbols and accounts alone', async (t) => {
  const db = await database(t);
  const acquired = deposit.date;
  const other = { ...position, acquired, symbol: 'ZQBB' };
  const closed = { ...sold, acquired };
  const history = {
    ...statement,
    transactions: [],
    openLots: { complete: true, rows: [other] },
    closedLots: [closed],
  };
  const second = { ...history, account: { ...account, id: 'ZQSECOND' } };
  equal((await takeIn(db, lines(history, second))).lotTrades, 6, 'lot trades were not stored');
  type Stored = { account: string; symbol: string; key: string; counted_on: string | null };
  const rows = async () => (await db.query<Stored>('select * from "transaction" order by account, key')).rows;
  const before = await snapshot(db);
  equal((await takeIn(db, lines(history, second))).lotTrades, 0, 'lot replay inserted trades');
  equal(await snapshot(db), before, 'lot replay changed stored rows');

  const counted = statement.day;
  await db.query('update "transaction" set counted_on = $1 where account = $2 and kind = $3', [
    counted,
    account.id,
    'sell',
  ]);
  const totals = async () =>
    (
      await db.query(
        `select account, symbol, kind, sum(quantity) as quantity, sum(amount) as amount
        from "transaction" where date <= $1 group by account, symbol, kind order by account, symbol, kind`,
        [sold.closed],
      )
    ).rows;
  const expectedTotals = await totals();
  const beforeReplacement = await rows();
  const { symbol, quantity, currency, cost } = position;
  const fill = { date: acquired, kind: 'buy', symbol, currency, quantity: quantity / 2, amount: cost / 2 };
  const real = {
    ...history,
    day: '2030-02-01',
    transactions: [
      { ...fill, key: 'ZQBUY1' },
      { ...fill, key: 'ZQBUY2' },
      { ...fill, key: 'ZQNEW', date: '2030-02-01' },
      {
        key: 'ZQSELL',
        date: sold.closed,
        kind: 'sell',
        symbol,
        currency,
        quantity,
        price: sold.proceeds / quantity,
        amount: sold.proceeds,
      },
    ],
  };
  const failure = await takeIn(db, `${lines(real)}{\n`).then(
    () => false,
    (error: unknown) => error instanceof Error && error.message === 'SyntaxError: take-in line 2',
  );
  assert.ok(failure, 'failed replacement did not report only its input line');
  equal(await rows(), beforeReplacement, 'a failed run removed lot trades or left real fills');
  const result = await takeIn(db, lines(real));
  equal([result.transactions, result.lotTrades, result.differed], [4, 0, 0], 'real fill import counts');
  equal(await totals(), expectedTotals, 'the replacement changed the historical totals');
  const after = await rows();
  equal(
    after.filter((row) => row.account !== account.id || row.symbol !== symbol),
    beforeReplacement.filter((row) => row.account !== account.id || row.symbol !== symbol),
    'replacement affected another account or symbol',
  );
  equal(
    after
      .filter((row) => row.account === account.id && row.symbol === symbol)
      .map(({ key, counted_on }) => ({ key, counted_on })),
    [
      { key: 'ZQBUY1', counted_on: acquired },
      { key: 'ZQBUY2', counted_on: acquired },
      { key: 'ZQNEW', counted_on: null },
      { key: 'ZQSELL', counted_on: counted },
    ],
    'real fills lost their counted days or inherited them without a match',
  );
  await takeIn(db, lines(history, real));
  equal(await rows(), after, 'a replay restored the superseded lot trades');
});

const lotHistory = {
  ...statement,
  source: 'ibkr',
  openLots: empty,
  closedLots: [{ ...sold, acquired: deposit.date }],
  transactions: [],
};
const purchase = {
  key: 'ZQBUY',
  kind: 'buy',
  date: deposit.date,
  symbol: position.symbol,
  quantity: position.quantity,
  amount: position.cost,
};

test('a partial fill cannot erase a lot sale or count part of the purchase twice', async (t) => {
  const db = await database(t);
  const partial = {
    ...lotHistory,
    transactionsComplete: false,
    transactions: [{ ...purchase, quantity: purchase.quantity / 2, amount: purchase.amount / 2 }],
  };
  await takeIn(db, lines(lotHistory));
  const before = await snapshot(db);
  equal((await takeIn(db, lines(partial))).incomplete, 1, 'deferred replacement was not reported');
  await takeIn(db, lines({ ...partial, openLots: incomplete, closedLots: [] }, lotHistory));
  equal(await snapshot(db), before, 'partial history changed lot trades');
  await assert.rejects(takeIn(db, lines({ ...partial, transactionsComplete: 'false' })), /take-in line 1$/);
  equal(await snapshot(db), before, 'invalid completeness changed history');
});

test('an older trade replaces the purchase without removing a later lot sale', async (t) => {
  const db = await database(t);
  const older = {
    ...lotHistory,
    day: purchase.date,
    closedLots: [],
    transactionsComplete: true,
    transactions: [purchase],
  };
  await takeIn(db, lines(lotHistory, older, older, lotHistory));
  equal(
    (await db.query('select key, counted_on from "transaction" order by date')).rows,
    [
      { key: purchase.key, counted_on: purchase.date },
      { key: `lot:sell:${sold.symbol}:${sold.currency}:${sold.closed}`, counted_on: sold.closed },
    ],
    'older history lost or duplicated a counted trade',
  );
});

test('selling a lot in parts leaves one purchase of the whole and adds only the sales', async (t) => {
  const db = await database(t);
  const purchased = { ...position, acquired: deposit.date, quantity: 4, cost: 40 };
  const first = { ...purchased, quantity: 1, cost: 10 };
  const last = { ...purchased, quantity: 3, cost: 30 };
  const listing = { ...statement, transactions: [], closedLots: [] };
  await takeIn(db, lines({ ...listing, openLots: { complete: true, rows: [purchased] } }));
  const sales = [
    { ...first, key: 'ZQSALE1', closed: '2030-02-01', proceeds: 12 },
    { ...last, key: 'ZQSALE2', closed: '2030-02-02', proceeds: 33 },
  ] as const;
  const partial = {
    ...listing,
    day: sales[0].closed,
    closedLots: sales.slice(0, 1),
    openLots: { complete: true, rows: [last] },
  };
  const final = { ...listing, day: sales[1].closed, closedLots: sales, openLots: empty };
  for (const input of [partial, final]) {
    const counts = await takeIn(db, lines(input));
    equal([counts.lotTrades, counts.differed], [1, 0], 'a partial sale changed the original purchase');
  }
  equal(
    (await db.query('select key, quantity, amount, counted_on from "transaction" order by date')).rows,
    [
      {
        key: `lot:buy:${purchased.symbol}:${purchased.currency}:${purchased.acquired}`,
        quantity: purchased.quantity,
        amount: purchased.cost,
        counted_on: purchased.acquired,
      },
      ...sales.map((sale) => ({
        key: `lot:sell:${sale.symbol}:${sale.currency}:${sale.closed}`,
        quantity: sale.quantity,
        amount: sale.proceeds,
        counted_on: null,
      })),
    ],
    'partial sales split the purchase or used the wrong counted days',
  );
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
  const good = run(lines({ ...statement, openLots: { complete: true, rows: [{ ...open, acquired: deposit.date }] } }));
  assert.equal(good.status, 0, 'command did not finish the valid import');
  assert.ok(
    good.stdout ===
      `${JSON.stringify({ accounts: 1, transactions: 2, lots: 1, evenings: 0, differed: 0, incomplete: 0, lotTrades: 1 })}\n` &&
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
