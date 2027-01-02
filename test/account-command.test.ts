import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { addAccount } from '../src/jobs/account.ts';
import { sync } from '../src/jobs/sync.ts';
import { type Db, parsers } from '../src/store/db.ts';
import { upgrade } from '../src/store/upgrade.ts';

const key = 'ZQ'.repeat(16);
const one = { source: 'flex', number: 'ZQ0001', portfolio: 'ZQMAIN', name: 'One', taxType: 'taxable' };
const report = `<FlexQueryResponse><FlexStatements><FlexStatement accountId="ZQ0001" toDate="20300131">
    <OpenPositions><OpenPosition symbol="ZQAA" currency="USD" position="2" costBasisMoney="70" positionValue="80"/>
      <OpenPosition symbol="ZQAA" currency="USD" levelOfDetail="LOT" position="2" costBasisMoney="70"/></OpenPositions>
    <CashReport><CashReportCurrency currency="USD" endingCash="50"/></CashReport><Trades/><Transfers/>
    <CashTransactions><CashTransaction transactionID="ZQT1" dateTime="20300102" currency="USD" type="Other Fees"
      amount="-5"/></CashTransactions></FlexStatement></FlexStatements></FlexQueryResponse>`;

test('the sync doesn’t know an added account, or a second run loses what is stored of it', async (t) => {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  const add = (values: object) => addAccount(db, JSON.stringify({ ...one, ...values }), key);
  const settings = { METRON_FLEX_TOKEN: 'ZQTOKEN', METRON_FLEX_QUERY: 'ZQQUERY', METRON_ACCOUNT_KEY: key };
  const run = () => sync(db, settings, async () => report);
  const stored = async (table: string) => (await db.query(`select * from ${table} order by 1, 2`)).rows;

  await run();
  assert.equal((await stored('holding')).length, 0);
  assert.deepEqual(await add({}), { added: 1, changed: 0 });
  await run();
  const [{ id } = { id: '' }] = (await db.query<{ id: string }>('select id from account')).rows;
  const holdings = (await db.query('select account, symbol from holding')).rows;
  assert.deepEqual(holdings, [{ account: id, symbol: 'ZQAA' }]);
  await db.query(`insert into evening (account, day, value, origin) values ($1, '2030-01-31', 80, 'own')`, [id]);

  const before = [await stored('"transaction"'), await stored('evening')];
  assert.deepEqual(await add({}), { added: 0, changed: 0 });
  assert.deepEqual(await add({ name: 'Two', taxType: null }), { added: 0, changed: 1 });
  assert.deepEqual(await add({ name: 'Two', taxType: null }), { added: 0, changed: 0 });
  assert.deepEqual([await stored('"transaction"'), await stored('evening')], before);
  assert.deepEqual(await add({ number: 'ZQ0002', portfolio: 'ZQOTHER', name: 'Two' }), { added: 1, changed: 0 });
  const accounts = (await db.query('select portfolio, name, tax_type, source from account order by 1')).rows;
  assert.deepEqual(accounts, [
    { portfolio: 'ZQMAIN', name: 'Two', tax_type: null, source: 'flex' },
    { portfolio: 'ZQOTHER', name: 'Two', tax_type: 'taxable', source: 'flex' },
  ]);

  await db.query(`update account set source = 'file' where portfolio = 'ZQOTHER'`);
  const other = { number: 'ZQ0002', portfolio: 'ZQOTHER', name: 'Two' };
  for (const name of ['Two', 'Three'])
    await assert.rejects(add({ ...other, name }), { message: 'Error: account source' });
  const { rows } = await db.query('select name, source from account where portfolio = $1', ['ZQOTHER']);
  assert.deepEqual(rows, [{ name: 'Two', source: 'file' }]);
  assert.deepEqual(await add({ name: 'Two', taxType: null }), { added: 0, changed: 0 });

  for (const [values, field] of [
    [{ number: undefined }, 'number'],
    [{ number: ' ZQ0003' }, 'number'],
    [{ number: 3 }, 'number'],
    [{ number: '--' }, 'number'],
    [{ number: 'zq0003' }, 'number'],
    [{ number: 'ZQ 3' }, 'number'],
    [{ number: 'ZQ\0' }, 'number'],
    [{ name: 'Z\0Q' }, 'name'],
    [{ portfolio: 'Z\ud800Q' }, 'portfolio'],
    [{ name: '' }, 'name'],
    [{ name: 'Flex ZQ0001' }, 'name'],
    [{ portfolio: 'zq-00 01' }, 'portfolio'],
    [{ name: 'ZQ０００1' }, 'name'],
    [{ name: 'ZxQ0№0y0 1' }, 'name'],
    [{ portfolio: 'Z\u0301Q0001' }, 'portfolio'],
    [{ taxType: undefined }, 'taxType'],
    [{ taxType: 'ZQWRONG' }, 'taxType'],
    [{ source: 'ZQWRONG' }, 'source'],
    [{ source: 'file' }, 'source'],
    [{ source: 'snaptrade' }, 'source'],
    [{ ZQ0003: 1 }, 'unknown field'],
  ] as const) {
    const input = JSON.stringify({ ...one, ...values });
    // The log of the database could keep the value, so it must not get there.
    const untouched = { query: () => assert.fail('the database got a wrong value') };
    await assert.rejects(addAccount(untouched, input, key), { message: `Error: account ${field}` });
  }
  await assert.rejects(addAccount(db, JSON.stringify(one), key.slice(1)), /^Error: Error: account METRON_ACCOUNT_KEY$/);
  const tables = ['account', 'statement', 'holding', 'lot', '"transaction"', 'evening'];
  assert.doesNotMatch(JSON.stringify(await Promise.all(tables.map(stored))), /ZQ000/);
  assert.equal((await stored('account')).length, 2);
});

test('an account is stored beside a sync that replaces it with what it read before', async () => {
  const asked: string[] = [];
  const db = {
    async query(text: string) {
      asked.push(text);
      return { rows: [] };
    },
  } as Db;
  await addAccount(db, JSON.stringify(one), key);
  assert.match(asked[1] ?? '', /pg_advisory_xact_lock\(hashtext\('metron\.take-in'\)\)/);
  assert.match(asked[3] ?? '', /^insert into account/);
});

test('the command prints the number of the account', () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const source = `import { PGlite } from ${JSON.stringify(import.meta.resolve('@electric-sql/pglite'))};
    export async function open() {
      const db = new PGlite();
      return { query: db.query.bind(db), end: () => db.close() };
    }`;
  const hook = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      if (url === ${url('../src/store/db.ts')}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} };
      return next(url, context);
    } });`;
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const args = ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, entry, 'account'];
  const env = { ...process.env, METRON_DATABASE_URL: 'ZQTEST', METRON_ACCOUNT_KEY: key };
  const run = (input: string) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, args, { input, encoding: 'utf8', env });
    return [status, stdout, stderr];
  };
  assert.deepEqual(run(JSON.stringify(one)), [0, '{"added":1,"changed":0}\n', '']);
  assert.deepEqual(run(JSON.stringify({ ...one, taxType: 'ZQ0001' })), [1, '', 'Error: account taxType\n']);
  assert.deepEqual(run('{"number": ZQ0001}'), [1, '', 'Error: account input\n']);
});
