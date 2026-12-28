import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { parsers } from '../src/store/db.ts';
import { takeIn } from '../src/store/take-in.ts';
import { upgrade } from '../src/store/upgrade.ts';
import { same } from './same.ts';

async function database(t: TestContext) {
  const db = new PGlite({ parsers });
  await upgrade(db);
  t.after(() => db.close());
  return db;
}

const account = { id: 'ZQACC', portfolio: 'ZQPF', name: 'ZQ Account', taxType: 'taxable' };
const holding = { symbol: 'ZQAA', quantity: 2, cost: 20, currency: 'USD', value: 25 };
const openLot = { symbol: 'ZQAA', quantity: 2, cost: 20, currency: 'USD', acquired: '2030-01-02' };
const transaction = { key: 't1', date: '2030-01-03', kind: 'deposit', amount: 100 };

function statement(over: Record<string, unknown> = {}) {
  return {
    type: 'statement',
    source: 'file',
    day: '2030-01-31',
    account,
    holdings: { complete: true, rows: [holding] },
    cash: [{ currency: 'USD', amount: 100 }],
    transactions: [transaction],
    openLots: { complete: true, rows: [openLot] },
    closedLots: [],
    ...over,
  };
}

function evening(over: Record<string, unknown> = {}) {
  return {
    type: 'evening',
    account: account.id,
    day: '2030-01-30',
    value: 25,
    cost: 20,
    cash: 100,
    shares: { ZQAA: 2 },
    ...over,
  };
}

function line(value: unknown) {
  return JSON.stringify(value);
}

async function snapshot(db: PGlite) {
  const tables = ['account', 'statement', 'holding', 'transaction', 'lot', 'evening'];
  const result: Record<string, unknown[]> = {};
  for (const table of tables) {
    const name = table === 'transaction' ? '"transaction"' : table;
    result[table] = (await db.query(`select * from ${name} order by 1, 2`)).rows;
  }
  return result;
}

test('the same input twice changes nothing', async (t) => {
  const db = await database(t);
  const input = [line(statement()), line(evening())];
  same(await takeIn(db, input), { accounts: 1, transactions: 1, lots: 0, evenings: 1, differed: 0, incomplete: 0 });
  const before = await snapshot(db);
  same(await takeIn(db, input), { accounts: 1, transactions: 0, lots: 0, evenings: 0, differed: 0, incomplete: 0 });
  assert.deepEqual(await snapshot(db), before);
});

test('complete empty holdings and open lots clear what was stored', async (t) => {
  const db = await database(t);
  await takeIn(db, [line(statement())]);
  await takeIn(db, [
    line(
      statement({
        day: '2030-02-28',
        holdings: { complete: true, rows: [] },
        openLots: { complete: true, rows: [] },
        transactions: [],
      }),
    ),
  ]);
  same((await db.query('select account from holding')).rows, []);
  same((await db.query('select account from lot where closed is null')).rows, []);
  same((await db.query('select holdings_day, lots_day from statement')).rows, [
    { holdings_day: '2030-02-28', lots_day: '2030-02-28' },
  ]);
});

test('incomplete holdings and open lots clear nothing and keep their day', async (t) => {
  const db = await database(t);
  await takeIn(db, [line(statement())]);
  await takeIn(db, [
    line(
      statement({
        day: '2030-02-28',
        holdings: { complete: false, rows: [] },
        openLots: { complete: false, rows: [] },
        transactions: [],
        cash: null,
      }),
    ),
  ]);
  same((await db.query('select symbol, quantity from holding')).rows, [{ symbol: 'ZQAA', quantity: 2 }]);
  same((await db.query('select symbol from lot where closed is null')).rows, [{ symbol: 'ZQAA' }]);
  same((await db.query('select day, cash, holdings_day, lots_day from statement')).rows, [
    { day: '2030-02-28', cash: null, holdings_day: '2030-01-31', lots_day: '2030-01-31' },
  ]);
});

test('a wrong line in the middle rolls the whole run back', async (t) => {
  const db = await database(t);
  await takeIn(db, [line(statement())]);
  const before = await snapshot(db);
  await assert.rejects(
    takeIn(db, [
      line(statement({ day: '2030-02-28', transactions: [{ ...transaction, key: 't2' }] })),
      '{"type":"statement","source":"file"',
      line(statement({ day: '2030-03-31', transactions: [{ ...transaction, key: 't3' }] })),
    ]),
    /Line 2/,
  );
  assert.deepEqual(await snapshot(db), before);
});

test('an own evening stays and a brought one is only added when absent', async (t) => {
  const db = await database(t);
  await takeIn(db, [line(statement({ transactions: [] }))]);
  await db.query("insert into evening (account, day, value, origin) values ($1, '2030-01-30', 25, 'own')", [
    account.id,
  ]);
  same(await takeIn(db, [line(evening({ value: 99 })), line(evening({ day: '2030-01-29' }))]), {
    evenings: 1,
  });
  same((await db.query('select day, value, origin from evening order by day')).rows, [
    { day: '2030-01-29', value: 25, origin: 'brought' },
    { day: '2030-01-30', value: 25, origin: 'own' },
  ]);
});

test('two accounts with the same name in two portfolios stay two', async (t) => {
  const db = await database(t);
  await takeIn(db, [
    line(statement({ account: { ...account, id: 'ZQONE', portfolio: 'ZQPF1', name: 'ZQ Same' }, transactions: [] })),
    line(statement({ account: { ...account, id: 'ZQTWO', portfolio: 'ZQPF2', name: 'ZQ Same' }, transactions: [] })),
  ]);
  same((await db.query('select id, portfolio, name from account order by id')).rows, [
    { id: 'ZQONE', portfolio: 'ZQPF1', name: 'ZQ Same' },
    { id: 'ZQTWO', portfolio: 'ZQPF2', name: 'ZQ Same' },
  ]);
});

test('an older statement changes nothing but adds missing transactions and sold lots', async (t) => {
  const db = await database(t);
  const newer = statement({
    day: '2030-06-30',
    holdings: { complete: true, rows: [{ ...holding, quantity: 3 }] },
    cash: [{ currency: 'USD', amount: 300 }],
    transactions: [{ ...transaction, key: 't2', date: '2030-06-01', amount: 300 }],
    closedLots: [
      {
        key: 'c2',
        symbol: 'ZQAA',
        quantity: 1,
        cost: 10,
        currency: 'USD',
        acquired: '2030-01-02',
        closed: '2030-05-01',
        proceeds: 15,
      },
    ],
  });
  await takeIn(db, [line(newer)]);
  const older = statement({
    day: '2030-05-31',
    holdings: { complete: true, rows: [] },
    cash: [{ currency: 'USD', amount: 100 }],
    transactions: [
      { ...transaction, key: 't1', date: '2030-05-01', amount: 100 },
      { ...transaction, key: 't2', date: '2030-06-01', amount: 301 },
    ],
    openLots: { complete: true, rows: [] },
    closedLots: [
      {
        key: 'c1',
        symbol: 'ZQAA',
        quantity: 1,
        cost: 10,
        currency: 'USD',
        acquired: '2030-01-02',
        closed: '2030-04-01',
        proceeds: 12,
      },
    ],
  });
  same(await takeIn(db, [line(older)]), { transactions: 1, lots: 1, differed: 1 });
  same((await db.query('select day, cash from statement')).rows, [
    { day: '2030-06-30', cash: [{ currency: 'USD', amount: 300 }] },
  ]);
  same((await db.query('select symbol, quantity from holding')).rows, [{ symbol: 'ZQAA', quantity: 3 }]);
  same((await db.query('select key, amount, counted_on from "transaction" order by key')).rows, [
    { key: 't1', amount: 100, counted_on: null },
    { key: 't2', amount: 300, counted_on: '2030-06-01' },
  ]);
  same((await db.query('select key from lot where closed is not null order by key')).rows, [
    { key: 'c1' },
    { key: 'c2' },
  ]);
});

test('transactions count on their own day until the first complete holdings, then stay empty', async (t) => {
  const db = await database(t);
  const announced = statement({
    day: '2029-12-31',
    holdings: { complete: false, rows: [] },
    openLots: { complete: false, rows: [] },
    cash: null,
    transactions: [],
  });
  const year = Array.from({ length: 12 }, (_, index) => {
    const month = String(index + 1).padStart(2, '0');
    return { key: `t${month}`, date: `2030-${month}-15`, kind: 'deposit', amount: 10 };
  });
  const brings = statement({ day: '2030-12-31', transactions: year });
  const next = statement({
    day: '2031-01-31',
    holdings: { complete: false, rows: [] },
    openLots: { complete: false, rows: [] },
    transactions: [{ key: 't13', date: '2031-01-15', kind: 'deposit', amount: 10 }],
  });
  same(await takeIn(db, [line(announced)]), { incomplete: 1 });
  same(await takeIn(db, [line(brings)]), { transactions: 12, incomplete: 0 });
  same(await takeIn(db, [line(next)]), { transactions: 1, incomplete: 1 });
  const rows = (
    await db.query<{ key: string; date: string; counted_on: string | null }>(
      'select key, date, counted_on from "transaction" order by key',
    )
  ).rows;
  for (const row of rows) {
    if (row.key === 't13') same(row, { key: 't13', counted_on: null });
    else same(row, { key: row.key, counted_on: row.date });
  }
});

test('an unknown source is refused and nothing changes', async (t) => {
  const db = await database(t);
  await takeIn(db, [line(statement())]);
  const before = await snapshot(db);
  await assert.rejects(
    takeIn(db, [
      line(statement({ day: '2030-02-28', transactions: [{ ...transaction, key: 't2' }] })),
      line(statement({ day: '2030-03-31', source: 'ZQSOURCE', transactions: [] })),
    ]),
    /Line 2/,
  );
  assert.deepEqual(await snapshot(db), before);
});

test('omitted and explicit null cost per share are different transactions', async (t) => {
  const db = await database(t);
  const transfer = {
    key: 'tr',
    date: '2030-01-03',
    kind: 'transfer-in',
    symbol: 'ZQAA',
    quantity: 2,
  };
  await takeIn(db, [line(statement({ transactions: [transfer] }))]);
  same(await takeIn(db, [line(statement({ transactions: [{ ...transfer, costPerShare: null }] }))]), {
    transactions: 0,
    differed: 1,
  });
  same(await takeIn(db, [line(statement({ transactions: [transfer] }))]), { transactions: 0, differed: 0 });

  await takeIn(db, [
    line(
      statement({
        account: { ...account, id: 'ZQACC2' },
        transactions: [{ ...transfer, key: 'tr2', costPerShare: null }],
      }),
    ),
  ]);
  same(
    await takeIn(db, [
      line(
        statement({
          account: { ...account, id: 'ZQACC2' },
          transactions: [{ ...transfer, key: 'tr2' }],
        }),
      ),
    ]),
    { transactions: 0, differed: 1 },
  );
});

test('open lot keys do not collide with sold lot keys', async (t) => {
  const db = await database(t);
  const sold = {
    key: 'open:0:ZQAA:',
    symbol: 'ZQAA',
    quantity: 1,
    cost: 10,
    currency: 'USD',
    acquired: '2030-01-02',
    closed: '2030-01-20',
    proceeds: 12,
  };
  await takeIn(db, [
    line(
      statement({
        day: '2030-01-31',
        holdings: { complete: false, rows: [] },
        openLots: { complete: false, rows: [] },
        closedLots: [sold],
        transactions: [],
      }),
    ),
  ]);
  same(
    await takeIn(db, [
      line(
        statement({
          day: '2030-02-28',
          openLots: { complete: true, rows: [{ ...openLot, acquired: null }] },
          closedLots: [],
          transactions: [],
        }),
      ),
    ]),
    { lots: 0, differed: 0 },
  );
  same((await db.query('select key from lot where closed is not null')).rows, [{ key: sold.key }]);
  same((await db.query('select count(*)::int as count from lot where closed is null')).rows, [{ count: 1 }]);

  await takeIn(db, [
    line(
      statement({
        account: { ...account, id: 'ZQACC2' },
        day: '2030-01-31',
        openLots: { complete: true, rows: [{ ...openLot, acquired: null }] },
        closedLots: [],
        transactions: [],
      }),
    ),
  ]);
  same(
    await takeIn(db, [
      line(
        statement({
          account: { ...account, id: 'ZQACC2' },
          day: '2030-02-28',
          openLots: { complete: false, rows: [] },
          closedLots: [sold],
          transactions: [],
        }),
      ),
    ]),
    { lots: 1, differed: 0 },
  );
  same((await db.query('select key from lot where account = $1 and closed is not null', ['ZQACC2'])).rows, [
    { key: sold.key },
  ]);
  same(
    (await db.query('select count(*)::int as count from lot where account = $1 and closed is null', ['ZQACC2'])).rows,
    [{ count: 1 }],
  );
});

test('no input at all is an error', async (t) => {
  const db = await database(t);
  await assert.rejects(takeIn(db, ''), /No input/);
  await assert.rejects(takeIn(db, []), /No input/);
  await assert.rejects(takeIn(db, '\n  \n'), /No input/);
});

test('bad invented data never appears in an error or command output', async (t) => {
  const db = await database(t);
  const values = ['ZQPRIVATEACC', 'ZQ Private Name', 'ZQSYMBOL', '98765.43', 'ZQBROKER'];
  const bad = line(
    statement({
      account: { ...account, id: values[0], name: values[1] },
      holdings: { complete: true, rows: [{ ...holding, symbol: values[2] }] },
      transactions: [{ ...transaction, amount: values[3], kind: 'buy', symbol: values[2] }],
    }),
  );
  const printed: string[] = [];
  for (const input of [[bad], [`${bad.slice(0, -1)} ${values[4]}`]]) {
    try {
      await takeIn(db, input);
    } catch (error) {
      printed.push(String(error), error instanceof Error ? (error.stack ?? '') : '');
    }
  }

  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const child = spawnSync(process.execPath, [main, 'take-in'], {
    input: `${bad}\n${bad.slice(0, -1)} ${values[4]}\n`,
    encoding: 'utf8',
    env: { ...process.env, METRON_DATABASE_URL: 'postgres://127.0.0.1:1/none' },
    timeout: 10000,
  });
  printed.push(child.stdout ?? '', child.stderr ?? '', String(child.error ?? ''));
  const output = printed.join('\n');
  for (const value of values) assert.ok(!output.includes(value), 'a private value was printed');
});
