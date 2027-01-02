import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { parsers } from '../src/store/db.ts';
import { upgrade } from '../src/store/upgrade.ts';
import { same } from './same.ts';

const db = new PGlite({ parsers });

before(async () => {
  await upgrade(db);
  await db.query("insert into account values ('one', 'sample', 'One', null, 'file')");
});

after(() => db.close());

test('a second upgrade keeps the account and records the step only once', async () => {
  await upgrade(db);
  same((await db.query('select name from step order by name')).rows, [
    { name: '001-start.sql' },
    { name: '002-transaction-cost-per-share.sql' },
    { name: '003-figure-side.sql' },
    { name: '004-explained.sql' },
    { name: '005-entered-cost.sql' },
    { name: '006-statement-total.sql' },
    { name: '007-difference.sql' },
  ]);
  same((await db.query('select id from account')).rows, [{ id: 'one' }]);
});

test('fractional shares and amounts come back as numbers', async () => {
  const { rows } = await db.query(`
    insert into holding (account, symbol, quantity, cost, currency)
    values ('one', 'ZQF', 0.125, 12.34, 'USD') returning quantity, cost
  `);
  same(rows, [{ quantity: 0.125, cost: 12.34 }]);
});

test('a transaction keeps its calendar day and starts uncounted', async () => {
  await db.query("set time zone 'Pacific/Auckland'");
  const { rows } = await db.query(`
    insert into "transaction" (account, key, date, currency, kind, amount)
    values ('one', 'first', '2030-01-07', 'USD', 'deposit', 10) returning date, counted_on
  `);
  same(rows, [{ date: '2030-01-07', counted_on: null }]);
});

test('an unknown tax type, source or origin cannot be stored', async () => {
  for (const sql of [
    "update account set tax_type = 'other'",
    "update account set source = 'other'",
    "insert into evening (account, day, origin) values ('one', '2030-01-07', 'other')",
  ]) {
    await assert.rejects(db.query(sql), { code: '23514' });
  }
});

test('a newer step prevents even a missing older step from running', async () => {
  await db.query('create schema newer');
  await db.query('set search_path to newer');
  await db.query('create table step (name text primary key)');
  await db.query("insert into step values ('999-future.sql')");
  same(await upgrade(db), { unknown: ['999-future.sql'] });
  same((await db.query('select name from step')).rows, [{ name: '999-future.sql' }]);
  await db.query('reset search_path');
});

test('a failed step rolls back and reports the code and step without the failing row', async () => {
  await db.query('create schema broken');
  await db.query('set search_path to broken');
  await db.query("create table step (name text primary key, private text default 'hidden' check (private is null))");
  await assert.rejects(upgrade(db), (error) => {
    assert.ok(error instanceof Error);
    same(error, { code: '23514', step: '001-start.sql' });
    assert.doesNotMatch(error.message + JSON.stringify(error), /hidden/);
    return true;
  });
  same((await db.query("select to_regclass('account') as name")).rows, [{ name: null }]);
  await db.query('reset search_path');
});
