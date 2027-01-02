import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { accountReturn } from '../src/core/account-return.ts';
import { choose } from '../src/core/choice.ts';
import { lots } from '../src/core/lots.ts';
import { sample } from '../src/data/sample.ts';
import type { Evening, Statement } from '../src/data/statement.ts';
import { parsers } from '../src/store/db.ts';
import { load } from '../src/store/portfolio.ts';
import { takeIn } from '../src/store/take-in.ts';
import { upgrade } from '../src/store/upgrade.ts';

const third = 1 / 3;
const at = { account: 'ZQ2', currency: 'SEK' };
const position = { symbol: 'ZQA', quantity: 0.1 + 0.2, cost: third, currency: 'SEK' };
const statement: Statement = {
  type: 'statement',
  source: 'file',
  day: '2030-01-31',
  account: { id: 'ZQ2', portfolio: 'ZQMAIN', name: 'ZQ Alpha', taxType: null },
  holdings: {
    complete: true,
    rows: [
      { ...position, value: 1e-7 },
      { ...position, symbol: 'ZQB', cost: null, value: null },
    ],
  },
  cash: [{ currency: 'SEK', amount: third }],
  transactions: [
    { ...at, key: 'ZQT9', date: '2030-01-02', kind: 'deposit', amount: 50 + third },
    { ...at, key: 'ZQT8', date: '2030-01-03', kind: 'split', symbol: 'ZQA', ratio: 2 },
    { ...at, key: 'ZQT7', date: '2030-01-03', kind: 'buy', symbol: 'ZQA', quantity: 2, price: third, fees: 0.1 },
    { ...at, key: 'ZQT1', date: '2030-01-03', kind: 'sell', symbol: 'ZQA', quantity: 2, price: third },
    { ...at, key: 'ZQT2', date: '2030-01-04', kind: 'transfer-in', symbol: 'ZQA', quantity: 1, costPerShare: null },
    { ...at, key: 'ZQT3', date: '2030-01-04', kind: 'transfer-in', symbol: 'ZQA', quantity: 1, marketValue: third },
    {
      ...at,
      key: 'ZQT4',
      date: '2030-01-05',
      kind: 'transfer-in',
      symbol: 'ZQA',
      quantity: 1,
      costPerShare: third,
      acquired: '2029-12-03',
    },
    { ...at, key: 'ZQT5', date: '2030-01-06', kind: 'exchange', amount: 1, toAmount: third, toCurrency: 'USD' },
  ],
  openLots: {
    complete: true,
    rows: Array.from({ length: 11 }, (_, i) => ({
      ...position,
      quantity: i + third,
      acquired: i ? '2030-01-02' : null,
    })),
  },
  closedLots: [
    { ...position, key: 'sold:1', acquired: null, closed: '2030-01-03', proceeds: null },
    { ...position, key: 'ZQL1', acquired: '2030-01-02', closed: '2030-01-04', proceeds: third },
  ],
};
const lines = (...rows: object[]) => rows.map((row) => JSON.stringify(row)).join('\n');
const evenings: Evening[] = [
  { type: 'evening', account: 'ZQ2', day: '2030-01-30', value: third, cost: 1, cash: 0.1, shares: { ZQA: third } },
  { type: 'evening', account: 'ZQ2', day: '2030-01-29', value: null, cost: null, cash: null, shares: null },
];

test('a stored portfolio loses a digit, a gap, a lot or its order, or takes in rows of another', async (t) => {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  const other = { ...statement, account: { ...statement.account, id: 'ZQ3', portfolio: 'ZQOTHER' } };
  const second = {
    ...statement,
    account: { ...statement.account, id: 'ZQ1', name: 'ZQ Beta', taxType: 'free' },
    transactions: [],
    closedLots: [],
  };
  const input = [other, second, statement, ...evenings, { ...evenings[0], account: 'ZQ3' }];
  await takeIn(db, input.map((row) => JSON.stringify(row)).join('\n'));
  await db.query("insert into account (id, portfolio, name, source) values ('ZQ4', 'ZQMAIN', 'ZQ Gamma', 'file')");

  const [first, beta, gamma, ...none] = await load(db, 'ZQMAIN');
  assert.deepEqual(none, []);
  assert.deepEqual(first, {
    account: statement.account,
    statement,
    holdingsDay: statement.day,
    counted: statement.transactions,
    evenings: [
      { day: '2030-01-29', holdings: null, cash: null, shares: null },
      { day: '2030-01-30', holdings: third, cash: 0.1, shares: { ZQA: third } },
    ],
  });
  assert.equal(beta?.account.taxType, 'free');
  assert.deepEqual(beta.evenings, []);
  assert.equal(gamma?.statement, null);
  assert.equal(gamma.holdingsDay, null);

  // A later statement without its holdings, and trades that are reported late.
  const partial = { ...statement, day: '2030-02-01', cash: null, holdings: { complete: false, rows: [] } };
  const sold = { ...at, key: 'ZQT6', date: '2030-01-31', kind: 'sell', symbol: 'ZQA', quantity: third, price: 1 };
  const [evening] = evenings;
  const after = [
    { ...evening, day: '2030-01-31' },
    { ...evening, day: '2030-02-01', shares: {} },
  ];
  await takeIn(
    db,
    lines({ ...partial, transactions: [sold, { ...sold, key: 'ZQT0', date: '2030-02-01', symbol: 'ZQB' }] }, ...after),
  );
  const [later] = await load(db, 'ZQMAIN');
  const { transactions, ...rest } = later?.statement ?? {};
  const { transactions: _, ...given } = partial;
  assert.deepEqual(rest, { ...given, holdings: { ...statement.holdings, complete: false } });
  assert.equal(transactions?.length, statement.transactions.length + 2);
  assert.equal(later?.holdingsDay, statement.day);
  assert.deepEqual(later.counted.map(({ key, date }) => [key, date]).slice(-2), [
    ['ZQT6', '2030-01-31'],
    ['ZQT0', '2030-02-01'],
  ]);

  await assert.rejects(load(db, 'ZQNONE'), { message: 'The portfolio has no accounts' });
  assert.equal((await load(db, 'ZQOTHER')).length, 1, 'the error left its transaction open');
});

test('a purchase counts before the evening that has it, or by evenings whose cash another currency moves', async (t) => {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  const evening = { type: 'evening', account: 'ZQ2', value: 90, cost: 50, cash: 9, shares: {} };
  const rows = [
    { ...evening, day: '2030-01-29' },
    { ...evening, day: '2030-01-30' },
    { ...evening, day: '2030-01-31', cash: 4, shares: { ZQA: 1 } },
  ];
  const buy = { key: 'ZQT1', date: '2030-01-30', currency: 'USD', kind: 'buy', symbol: 'ZQA', quantity: 1, price: 5 };
  const day = async (currency: string) => {
    const one = { ...statement, transactions: [buy], cash: [{ currency, amount: 4 }] };
    await takeIn(db, lines(one, ...rows));
    return (await load(db, 'ZQMAIN'))[0]?.counted.map(({ date }) => date);
  };
  assert.deepEqual(await day('USD'), ['2030-01-31']);
  assert.deepEqual(await day('SEK'), ['2030-01-30']);
});

test('a price that comes late is a loss of one day and a gain of the next', async (t) => {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  const shares = { ZQA: 1, ZQF: 1 };
  const evening = { type: 'evening', account: 'ZQ2', cost: 50, cash: 9, shares };
  const rows = [
    { ...evening, day: '2030-01-29', value: 90 },
    { ...evening, day: '2030-01-30', value: 50 },
    { ...evening, day: '2030-01-31', value: 90 },
  ];
  await takeIn(db, [statement, ...rows].map((row) => JSON.stringify(row)).join('\n'));
  await db.exec(`update evening set without_price = case day when '2030-01-30' then '{ZQF}' when '2030-01-31' then '{}' end
    ::text[]`);
  const [stored] = await load(db, 'ZQMAIN');
  const evenings = stored?.evenings ?? [];
  assert.deepEqual(
    evenings.map(({ holdings, cash, shares: held }) => [holdings, cash, held]),
    [90, null, 90].map((value) => [value, 9, shares]),
  );

  const { portfolio } = choose(
    {
      ...sample.portfolio,
      accounts: { ZQ: evenings.map((one) => ({ ...one, cash: { USD: one.cash ?? NaN } })) },
      taxTypes: { ZQ: 'taxable' },
      holdings: [],
      transactions: [],
    },
    [],
  );
  const { days } = accountReturn({ observations: portfolio.observations, transactions: [], ratesByDay: {} });
  assert.deepEqual(
    days.map((one) => one.return),
    [0],
  );
});

test('an entered cost is ignored, goes to other shares, or wins over that of the broker', async (t) => {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  const on = { ...at, date: '2030-01-10', symbol: 'ZQA' };
  const arrived = { ...on, key: 'ZQT1', kind: 'transfer-in', quantity: 4, costPerShare: null };
  const sold = { ...on, key: 'ZQT2', kind: 'sell', date: '2030-02-09', quantity: 4, price: 10 };
  const others = [
    { ...on, key: 'ZQT3', kind: 'buy', quantity: 1, price: 5 },
    { ...on, key: 'ZQT4', kind: 'transfer-in', symbol: 'ZQB', quantity: 1 },
    { ...on, key: 'ZQT5', kind: 'transfer-in', date: '2030-01-11', quantity: 1 },
  ];
  const take = (...rows: object[]) => takeIn(db, rows.map((row) => JSON.stringify(row)).join('\n'));
  const entered = { type: 'cost', account: 'ZQ2', symbol: 'ZQA', date: '2030-01-10', costPerShare: 7 };
  const read = async () => {
    const [stored] = await load(db, 'ZQMAIN');
    assert.ok(stored?.statement);
    return [lots(stored.statement.transactions), lots(stored.counted)];
  };
  const first = (await take({ ...statement, transactions: [arrived, sold, ...others], closedLots: [] })).transactions;
  assert.equal(first, 5);
  const [before] = await read();
  await take({ ...entered, acquired: '2029-12-10' });
  for (const { open, closed } of await read()) {
    // The sale takes the oldest lots: these are the shares that arrived.
    assert.deepEqual(
      closed.map(({ acquired, quantity, cost, gain }) => [acquired, quantity, cost, gain]),
      [['2029-12-10', 4, 28, 12]],
    );
    const kept = open.map(({ symbol, acquired, cost }) => [symbol, acquired, cost]);
    assert.deepEqual(kept, [
      ['ZQA', '2030-01-10', 5],
      ['ZQA', null, null],
      ['ZQB', null, null],
    ]);
  }
  assert.ok(before?.closed.some(({ gain }) => gain === null));

  await take({ ...entered, acquired: '2029-12-10', costPerShare: 0 });
  for (const { closed } of await read()) assert.deepEqual([closed[0]?.cost, closed[0]?.gain], [0, 40]);

  // The broker gives a cost after all. What isn't the same transfer stays as it is.
  const give = async (...rows: object[]) => (await take({ ...statement, transactions: rows, closedLots: [] })).differed;
  const row = async () => (await db.query(`select * from "transaction" where key in ('ZQT1', 'ZQT3')`)).rows;
  const stored = await row();
  const costs = { kind: 'transfer-in', costPerShare: 9 };
  assert.equal(await give({ ...arrived, ...costs, currency: 'USD' }, { ...others[0], price: undefined, ...costs }), 2);
  assert.deepEqual(await row(), stored);
  assert.equal(await give({ ...arrived, ...costs }), 0);
  for (const { closed } of await read()) {
    assert.deepEqual(
      closed.map(({ quantity, cost }) => [quantity, cost]),
      [[4, 36]],
    );
  }
  await db.exec(`update "transaction" set cost_per_share = null, acquired = '2029-12-20' where key = 'ZQT1'`);
  await give({ ...arrived, ...costs });
  for (const { closed } of await read()) assert.deepEqual([closed[0]?.cost, closed[0]?.acquired], [36, '2029-12-20']);
});
