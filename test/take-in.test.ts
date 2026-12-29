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
    ['account', 'statement', 'holding', 'lot', '"transaction"', 'evening', 'replaced_lot_trade'].map(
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

const bought = { ...position, acquired: deposit.date };
const sale = { ...sold, acquired: bought.acquired };
const other = { ...bought, symbol: 'ZQBB' };
const lotHistory = { ...statement, openLots: { complete: true, rows: [other] }, closedLots: [sale], transactions: [] };
const buy = {
  key: 'ZQBUY',
  kind: 'buy',
  date: bought.acquired,
  symbol: bought.symbol,
  quantity: bought.quantity,
  amount: bought.cost,
};
const sell = {
  key: 'ZQSELL',
  kind: 'sell',
  date: sale.closed,
  symbol: sale.symbol,
  quantity: sale.quantity,
  price: sale.proceeds / sale.quantity,
  amount: sale.proceeds,
};
const buyKey = `lot:buy:${bought.symbol}:${bought.currency}:${bought.acquired}`;
const sellKey = `lot:sell:${sale.symbol}:${sale.currency}:${sale.closed}`;

async function tradeRows(db: PGlite) {
  return (await db.query<{ key: string }>('select key, counted_on, quantity, amount from "transaction" order by key'))
    .rows;
}

test('real fills replace lot trades atomically without changing totals or another symbol or account', async (t) => {
  const db = await database(t);
  const second = { ...lotHistory, account: { ...account, id: 'ZQSECOND' } };
  const totals = async () =>
    (
      await db.query(
        `select account, symbol, kind, sum(quantity) as quantity, sum(amount) as amount
     from "transaction" group by account, symbol, kind order by account, symbol, kind`,
      )
    ).rows;
  equal((await takeIn(db, lines(lotHistory, second))).lotTrades, 6, 'lot buys and sales were not imported');
  await db.query('update "transaction" set counted_on = $1 where account = $2 and key = $3', [
    statement.day,
    account.id,
    sellKey,
  ]);
  const before = await snapshot(db);
  equal((await takeIn(db, lines(lotHistory, second))).lotTrades, 0, 'a replay inserted lot trades');
  equal(await snapshot(db), before, 'a replay changed a stored lot trade');
  const baseline = await totals();
  const fill = { ...buy, quantity: buy.quantity / 2, amount: buy.amount / 2 };
  const real = { ...lotHistory, transactions: [fill, { ...fill, key: 'ZQFILL' }, sell] };
  await assert.rejects(takeIn(db, `${lines(real)}{\n`), /take-in line 2$/);
  equal(await snapshot(db), before, 'replacement survived a rollback');
  equal((await takeIn(db, lines(real))).transactions, 3, 'not all replacement fills were imported');
  equal(await totals(), baseline, 'replacement changed totals for a symbol or account');
  const after = await snapshot(db);
  const flags = await db.query('select key, counted_on from "transaction" where account = $1 order by key', [
    account.id,
  ]);
  equal(
    flags.rows,
    [
      { key: buy.key, counted_on: buy.date },
      { key: 'ZQFILL', counted_on: buy.date },
      { key: sell.key, counted_on: statement.day },
      { key: `lot:buy:${other.symbol}:${other.currency}:${other.acquired}`, counted_on: other.acquired },
    ],
    'replacement changed counted days or removed the wrong trades',
  );
  await takeIn(db, lines(lotHistory, real));
  equal(await snapshot(db), after, 'replay changed the replacement');
});

test('a partial history cannot replace a whole lot trade with one fill or drop a sale', async (t) => {
  const db = await database(t);
  const partial = {
    ...lotHistory,
    transactionsComplete: false,
    transactions: [{ ...buy, quantity: buy.quantity / 2, amount: buy.amount / 2 }],
  };
  equal((await takeIn(db, lines(partial))).incomplete, 1, 'deferred history was not reported');
  const before = await tradeRows(db);
  equal(before.length, 3, 'partial history prevented lot trades');
  equal(
    (await takeIn(db, lines({ ...partial, openLots: incomplete, closedLots: [] }))).incomplete,
    1,
    'stored lot trades did not protect against a partial history',
  );
  equal(await tradeRows(db), before, 'partial history changed history');
  await assert.rejects(takeIn(db, lines({ ...partial, transactionsComplete: 'false' })), /take-in line 1$/);
  equal(await tradeRows(db), before, 'malformed completeness changed history');
});

test('an older real buy cannot erase later lot trades or suppress new lot history', async (t) => {
  const db = await database(t);
  const early = {
    ...lotHistory,
    source: 'ibkr',
    day: buy.date,
    openLots: empty,
    closedLots: [],
    transactionsComplete: true,
    transactions: [buy],
  };
  await takeIn(db, lines(lotHistory, early));
  const after = await tradeRows(db);
  equal(
    after.map(({ key }) => key).sort(),
    [buy.key, `lot:buy:${other.symbol}:${other.currency}:${other.acquired}`, sellKey].sort(),
    'older history lost or duplicated a trade',
  );
  await takeIn(db, lines(lotHistory));
  equal(await tradeRows(db), after, 'lot replay restored an earlier purchase');
  const newLot = { ...bought, acquired: '2030-02-01' };
  const newSale = { ...newLot, key: 'ZQLATERSALE', closed: '2030-02-02', proceeds: sale.proceeds };
  const later = { ...lotHistory, day: newSale.closed, closedLots: [sale, newSale] };
  equal((await takeIn(db, lines(later))).lotTrades, 2, 'real history suppressed a later purchase or sale');
});

test('complete history without lots covers corrected lot dates and kinds through its day', async (t) => {
  const db = await database(t);
  const real = { ...lotHistory, openLots: incomplete, closedLots: [], transactions: [buy] };
  await takeIn(db, lines(real, { ...real, day: buy.date }));
  const before = await tradeRows(db);
  const corrected = { ...bought, acquired: real.day, cost: null };
  const listing = { ...real, openLots: { complete: true, rows: [corrected] }, transactions: [] };
  equal((await takeIn(db, lines(listing))).lotTrades, 0, 'an older import reopened covered history');
  equal(await tradeRows(db), before, 'a corrected lot duplicated a real purchase');
});

test('a differing real purchase does not block replacement of a later lot sale', async (t) => {
  const db = await database(t);
  const early = { ...lotHistory, day: buy.date, openLots: empty, closedLots: [], transactions: [buy] };
  await takeIn(db, lines({ ...lotHistory, openLots: empty }, early));
  const corrected = { ...early, day: sale.closed, transactions: [{ ...buy, amount: 7 }, sell] };
  const result = await takeIn(db, lines(corrected));
  equal([result.differed, result.transactions], [1, 1], 'history difference or new sale was missed');
  equal(
    await tradeRows(db),
    [buy, sell].map(({ key, date, quantity, amount }) => ({ key, counted_on: date, quantity, amount })),
    'a correction overwrote the purchase or failed to replace the sale',
  );
});

test('a corrected trade date stays uncounted and the superseded lot cannot return', async (t) => {
  const db = await database(t);
  const shifted = { ...buy, date: sale.closed };
  const history = { ...lotHistory, holdings: incomplete, openLots: empty };
  // The initial complete history can lack lots; a replay still has the old lot dates.
  await takeIn(db, lines(history, { ...history, openLots: incomplete, closedLots: [], transactions: [shifted, sell] }));
  await takeIn(db, lines(history));
  equal(
    await tradeRows(db),
    [
      { key: buy.key, counted_on: null, quantity: buy.quantity, amount: buy.amount },
      { key: sell.key, counted_on: sell.date, quantity: sell.quantity, amount: sell.amount },
    ],
    'an unmatched trade inherited a date or a superseded lot returned',
  );
});

test('selling a lot in parts does not shrink or duplicate the original purchase', async (t) => {
  const db = await database(t);
  const listing = { ...lotHistory, closedLots: [] };
  const half = { ...bought, quantity: bought.quantity / 2, cost: bought.cost / 2 };
  const first = { ...half, key: sale.key, closed: sale.closed, proceeds: sale.proceeds / 2 };
  const last = { ...first, key: 'ZQFINAL', closed: '2030-02-01' };
  await takeIn(db, lines({ ...listing, day: bought.acquired, openLots: { complete: true, rows: [bought] } }));
  for (const [openLots, closedLots] of [
    [{ complete: true, rows: [half] }, [first]],
    [empty, [first, last]],
  ] as const) {
    const result = await takeIn(db, lines({ ...listing, day: closedLots.at(-1)?.closed, openLots, closedLots }));
    equal([result.lotTrades, result.differed], [1, 0], 'a partial sale changed the purchase or missed a sale');
  }
  equal(
    await tradeRows(db),
    [
      { key: buyKey, counted_on: bought.acquired, quantity: bought.quantity, amount: bought.cost },
      ...[first, last].map((row) => ({
        key: `lot:sell:${row.symbol}:${row.currency}:${row.closed}`,
        counted_on: null,
        quantity: row.quantity,
        amount: row.proceeds,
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
  const good = run(lines(lotHistory));
  assert.equal(good.status, 0, 'command did not finish the valid import');
  assert.ok(
    good.stdout ===
      `${JSON.stringify({ accounts: 1, transactions: 3, lots: 1, evenings: 0, differed: 0, incomplete: 0, lotTrades: 3 })}\n` &&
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
