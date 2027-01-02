import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { accountId } from '../src/brokers/account-id.ts';
import { ExpiredTokenError } from '../src/brokers/flex-fetch.ts';
import { sync } from '../src/jobs/sync.ts';
import { type Db, parsers } from '../src/store/db.ts';
import { upgrade } from '../src/store/upgrade.ts';

const key = 'ZQ'.repeat(16);
const settings = { METRON_FLEX_TOKEN: 'ZQTOKEN', METRON_FLEX_QUERY: 'ZQQUERY', METRON_ACCOUNT_KEY: key };
const number = 'ZQU1';
const name = 'ZQ Private Name';

function statement(id: string, { from = '20300101', day = '20300131', quantity = '2', fee = '-5' } = {}) {
  return `<FlexStatement accountId="${id}" fromDate="${from}" toDate="${day}">
    <OpenPositions>
      <OpenPosition symbol="ZQAA" currency="USD" position="${quantity}" costBasisMoney="7000" positionValue="8000"/>
      <OpenPosition symbol="ZQAA" currency="USD" levelOfDetail="LOT" position="2" costBasisMoney="7000"/>
    </OpenPositions>
    <CashReport><CashReportCurrency currency="USD" endingCash="50"/></CashReport><Trades/><Transfers/>
    <CashTransactions>
      <CashTransaction transactionID="ZQT1" dateTime="20300102" currency="USD" type="Other Fees" amount="${fee}"/>
    </CashTransactions></FlexStatement>`;
}

const withoutTransfers = (xml: string) => xml.replace('<Transfers/>', '');
const withoutCash = (xml: string) => xml.replace(/<CashReport>.*<\/CashReport>/, '');

function report(...statements: string[]) {
  return `<FlexQueryResponse><FlexStatements>${statements.join('')}</FlexStatements></FlexQueryResponse>`;
}

const addAccounts = `insert into account (id, portfolio, name, tax_type, source) values
  ('${accountId(key, 'flex', number)}', 'ZQPORTFOLIO', '${name}', 'deferred', 'flex'),
  ('${accountId(key, 'flex', 'ZQU2')}', 'ZQPORTFOLIO', 'ZQ Two', null, 'flex'),
  ('${accountId(key, 'flex', 'ZQU3')}', 'ZQPORTFOLIO', 'ZQ Three', null, 'file')`;

async function database(t: TestContext) {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  await db.exec(addAccounts);
  return { db, run: (...statements: string[]) => sync(db, settings, async () => report(...statements)) };
}

async function snapshot(db: PGlite) {
  const tables = ['account', 'statement', 'holding', 'lot', '"transaction"'];
  return Promise.all(tables.map(async (table) => (await db.query(`select * from ${table} order by 1, 2`)).rows));
}

test('a second run adds nothing, and only known flex accounts are stored, without their number', async (t) => {
  const { db, run } = await database(t);
  const [accounts] = await snapshot(db);
  const all = [statement(number), withoutTransfers(statement('ZQU2')), statement('ZQU3'), statement('ZQU4')];
  const result = { complete: 1, incomplete: 1, unknown: 2, differed: 0, failure: null };
  assert.deepEqual(await run(...all), result);
  const before = await snapshot(db);
  assert.deepEqual(before[0], accounts);
  assert.deepEqual(
    before.slice(1).map((rows) => rows.length),
    [2, 2, 2, 1],
  );
  assert.doesNotMatch(JSON.stringify(before), /ZQU\d/);
  assert.deepEqual(await run(...all), result);
  assert.deepEqual(await snapshot(db), before);
});

test('an account that the report leaves out is not complete, even if it was', async (t) => {
  const { run } = await database(t);
  assert.equal((await run(statement(number), statement('ZQU2'))).complete, 2);
  const result = { complete: 1, incomplete: 1, unknown: 0, differed: 0, failure: null };
  assert.deepEqual(await run(statement(number)), result);
  assert.deepEqual(await run(statement('ZQU4')), {
    complete: 0,
    incomplete: 2,
    unknown: 1,
    differed: 0,
    failure: 'no known account',
  });
});

test('a failure keeps the last state and says its kind', async (t) => {
  const { db, run } = await database(t);
  await run(statement(number));
  const before = await snapshot(db);
  const reject = (error: Error) => sync(db, settings, () => Promise.reject(error));
  assert.equal((await reject(new ExpiredTokenError())).failure, 'expired');
  assert.equal((await reject(new Error())).failure, 'fetch');
  assert.equal(
    (await run(statement(number, { quantity: '3' }), statement('ZQU2', { quantity: 'bad' }))).failure,
    'report',
  );
  await db.exec('alter table holding add check (quantity < 3)');
  const refused = await run(statement('ZQU2'), statement(number, { quantity: '3' }));
  assert.deepEqual(refused, { complete: null, incomplete: null, unknown: null, differed: null, failure: 'store' });
  assert.deepEqual(await snapshot(db), before);
});

test('an older report does not make a newer stored statement complete', async (t) => {
  const { run } = await database(t);
  const newer = statement(number, { day: '20300201' });
  const older = statement(number);
  for (const [xml, complete] of [
    [withoutTransfers(newer), 0],
    [older, 0],
    [withoutCash(older), 0],
    [withoutCash(newer), 0],
    [older, 0],
    [newer, 1],
    [older, 0],
    [older + newer, 1],
    [withoutTransfers(older) + newer, 0],
    // What is stored of that day stays whole, but the newest answer wasn't.
    [withoutCash(newer), 0],
    [newer, 1],
  ] as const) {
    assert.equal((await run(xml)).complete, complete);
  }
});

test('a correction in a later report is stored beside what it corrects, or one of an earlier month is', async (t) => {
  const { db, run } = await database(t);
  await run(statement(number), statement('ZQU2'));
  const result = { complete: 2, incomplete: 0, unknown: 0, differed: 1, failure: null };
  assert.deepEqual(await run(statement(number, { fee: '-6' }), statement('ZQU2')), result);
  const fees = async () => {
    const { rows } = await db.query<{ amount: number }>(
      `select amount from "transaction" where account = '${accountId(key, 'flex', number)}' order by key`,
    );
    return rows.map(({ amount }) => amount);
  };
  assert.deepEqual(await fees(), [6]);
  // A report of February lists a fee that is dated in January. It comes each morning while the report has its day.
  const reported = (from: string) =>
    statement(number, { from, day: '20300228', fee: '-7' }).replace(' dateTime', ' reportDate="20300210" dateTime');
  for (const from of ['20300201', '20300202', '20300210']) {
    assert.equal((await run(reported(from), statement('ZQU2'))).complete, 2);
    assert.deepEqual(await fees(), [6, 7]);
  }
  // Without the day of its listing nobody can say whether it is there already.
  const undated = await run(reported('20300201').replace(' reportDate="20300210"', ''), statement('ZQU2'));
  assert.equal(undated.complete, 1);
  assert.deepEqual(await fees(), [6, 7]);
});

test('no other import can change an account between reading it and counting', async (t) => {
  const { db } = await database(t);
  const held: boolean[] = [];
  const locked = async () => (await db.query("select from pg_locks where locktype = 'advisory'")).rows.length > 0;
  const watched: Db = {
    async query(text, values) {
      if (/from account where|^begin|^select account, day from statement/.test(text)) held.push(await locked());
      return db.query(text, values);
    },
  };
  await sync(watched, settings, async () => {
    assert.equal(await locked(), false);
    return report(statement(number));
  });
  assert.deepEqual(held, [true, true, true]);
  await sync(db, settings, async () => 'bad');
  assert.equal(await locked(), false);
});

test('a missing setting or a short key stops before the broker is asked', async () => {
  const db = { query: () => assert.fail('the database was asked') };
  const fetch = () => assert.fail('the broker was asked');
  for (const [METRON_ACCOUNT_KEY, failure] of [
    [undefined, 'settings'],
    [key.slice(1), 'short key'],
    ['😀'.repeat(16), 'short key'],
  ]) {
    assert.equal((await sync(db, { ...settings, METRON_ACCOUNT_KEY }, fetch)).failure, failure);
  }
});

test('the command prints one line of JSON and nothing of a bad report', () => {
  // Run the real entry point with only its connection and the network replaced.
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const source = `import { PGlite } from ${JSON.stringify(import.meta.resolve('@electric-sql/pglite'))};
    import { upgrade } from ${url('../src/store/upgrade.ts')};
    export async function open() {
      const db = new PGlite({ parsers: { 1082: (day) => day } });
      await upgrade(db);
      await db.exec(${JSON.stringify(addAccounts)});
      return { query: db.query.bind(db), end: () => db.close() };
    }`;
  const run = (xml: string, ...rest: string[]) => {
    const hook = `import { registerHooks } from 'node:module';
      registerHooks({ load(url, context, next) {
        if (url === ${url('../src/store/db.ts')}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} };
        return next(url, context);
      } });
      globalThis.fetch = async (url) => new Response(url.pathname.endsWith('/SendRequest')
        ? '<Response><Status>Success</Status><ReferenceCode>1</ReferenceCode></Response>'
        : ${JSON.stringify(xml)});`;
    const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
    const args = ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, entry, 'sync', ...rest];
    const env = { ...process.env, ...settings, METRON_DATABASE_URL: 'ZQTEST' };
    const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8', env });
    return { status, printed: stdout + stderr };
  };
  assert.deepEqual(run(report(statement(number))), {
    status: 0,
    printed: '{"complete":1,"incomplete":1,"unknown":0,"differed":0,"failure":null}\n',
  });

  const bad = run(report(statement('ZQU4'), statement(number, { quantity: '9000 ZQBAD' })));
  for (const value of ['7000', '8000', '9000', 'ZQBAD', 'ZQAA', name, 'ZQPORTFOLIO', number, 'ZQU4', 'ZQTOKEN', key]) {
    assert.ok(!bad.printed.includes(value), 'the command printed a private value');
  }
  const failure = (kind: string) => ({
    status: 1,
    printed: `{"complete":null,"incomplete":null,"unknown":null,"differed":null,"failure":"${kind}"}\n`,
  });
  assert.deepEqual(bad, failure('report'));
  assert.deepEqual(run('', 'extra'), failure('arguments'));
});
