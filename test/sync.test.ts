import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { Snaptrade } from 'snaptrade-typescript-sdk';
import { accountId } from '../src/brokers/account-id.ts';
import { ExpiredTokenError } from '../src/brokers/flex-fetch.ts';
import { sync } from '../src/jobs/sync.ts';
import { type Db, parsers } from '../src/store/db.ts';
import { upgrade } from '../src/store/upgrade.ts';

const key = 'ZQ'.repeat(16);
const settings = { METRON_FLEX_TOKEN: 'ZQTOKEN', METRON_FLEX_QUERY: 'ZQQUERY', METRON_ACCOUNT_KEY: key };
const number = 'ZQU1';
const name = 'ZQ Private Name';

function statement(id: string, quantity = '2', rest = '<Transfers/>') {
  return `<FlexStatement accountId="${id}" toDate="20300131">
    <OpenPositions>
      <OpenPosition symbol="ZQAA" currency="USD" position="${quantity}" costBasisMoney="7000" positionValue="8000"/>
      <OpenPosition symbol="ZQAA" currency="USD" levelOfDetail="LOT" position="2" costBasisMoney="7000"/>
    </OpenPositions>
    <CashReport><CashReportCurrency currency="USD" endingCash="50"/></CashReport><Trades/>
    <CashTransactions><CashTransaction dateTime="20300102" currency="USD" type="Other Fees" amount="-5"/></CashTransactions>
    ${rest}</FlexStatement>`;
}

function report(...statements: string[]) {
  return `<FlexQueryResponse><FlexStatements>${statements.join('')}</FlexStatements></FlexQueryResponse>`;
}

const addAccounts = `insert into account (id, portfolio, name, tax_type, source) values
  ('${accountId(key, number)}', 'ZQPORTFOLIO', '${name}', 'deferred', 'flex'),
  ('${accountId(key, 'ZQU2')}', 'ZQPORTFOLIO', 'ZQ Two', null, 'flex'),
  ('${accountId(key, 'ZQU3')}', 'ZQPORTFOLIO', 'ZQ Three', null, 'file')`;

async function database(t: TestContext) {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  await db.exec(addAccounts);
  return db;
}

async function snapshot(db: PGlite) {
  const tables = ['account', 'statement', 'holding', 'lot', '"transaction"'];
  return Promise.all(tables.map(async (table) => (await db.query(`select * from ${table} order by 1, 2`)).rows));
}

test('an account does not change its id', () => {
  // By hand: printf 'flex:ZQU1' | openssl dgst -sha256 -hmac ZQZQZQZQZQZQZQZQZQZQZQZQZQZQZQZQ
  assert.equal(accountId(key, number), '5eae910562493395');
});

test('a second run adds nothing, and only known flex accounts are stored, without their number', async (t) => {
  const db = await database(t);
  const [accounts] = await snapshot(db);
  const xml = report(statement(number), statement('ZQU2', '2', ''), statement('ZQU3'), statement('ZQU4'));
  const run = () => sync(db, settings, async () => xml);
  const result = { complete: 1, incomplete: 1, unknown: 2, differed: 0, failure: null };
  assert.deepEqual(await run(), result);
  const before = await snapshot(db);
  assert.deepEqual(before[0], accounts);
  assert.deepEqual(
    before.slice(1).map((rows) => rows.length),
    [2, 2, 2, 2],
  );
  assert.ok(!/ZQU\d/.test(JSON.stringify(before)));
  assert.deepEqual(await run(), result);
  assert.deepEqual(await snapshot(db), before);
});

test('an account missing from the report is not complete, and a failure keeps the last state and says its kind', async (t) => {
  const db = await database(t);
  const first = await sync(db, settings, async () => report(statement(number)));
  assert.deepEqual(first, { complete: 1, incomplete: 1, unknown: 0, differed: 0, failure: null });
  const before = await snapshot(db);
  const failure = async (fetch: () => Promise<string>) => {
    const result = await sync(db, settings, fetch);
    assert.deepEqual(await snapshot(db), before);
    return [result.failure, result.complete, result.unknown];
  };
  assert.deepEqual(await failure(() => Promise.reject(new ExpiredTokenError())), ['expired', null, null]);
  assert.deepEqual(await failure(() => Promise.reject(new Error())), ['fetch', null, null]);
  const cut = report(statement(number, '3'), statement('ZQU2', 'bad'));
  assert.deepEqual(await failure(async () => cut), ['report', null, null]);
  assert.deepEqual(await failure(async () => report(statement('ZQU4'))), ['no known account', null, 1]);
  await db.exec('alter table holding add check (quantity < 3)');
  const refused = report(statement('ZQU2'), statement(number, '3'));
  assert.deepEqual(await failure(async () => refused), ['store', null, 0]);
});

test('an older report does not hide that the stored statement is incomplete', async (t) => {
  const db = await database(t);
  const newer = statement(number)
    .replace('20300131', '20300201')
    .replace(/<CashReport>.*<\/CashReport>/, '');
  for (const xml of [newer, statement(number)]) {
    const { complete, incomplete } = await sync(db, settings, async () => report(xml));
    assert.deepEqual([complete, incomplete], [0, 2]);
  }
});

test('a corrected transaction is counted and only its own account is not complete', async (t) => {
  const db = await database(t);
  const run = (amount: string) => {
    const fee = (id: string, value: string) =>
      statement(id).replace('amount="-5"', `transactionID="ZQT1" amount="${value}"`);
    return sync(db, settings, async () => report(fee(number, amount), fee('ZQU2', '-5')));
  };
  assert.deepEqual(await run('-5'), { complete: 2, incomplete: 0, unknown: 0, differed: 0, failure: null });
  const before = await snapshot(db);
  assert.deepEqual(await run('-6'), { complete: 1, incomplete: 1, unknown: 0, differed: 1, failure: null });
  assert.deepEqual(await snapshot(db), before);
});

test('no other import can change an account between reading and storing it', async (t) => {
  const db = await database(t);
  const held: unknown[] = [];
  const locks = async () => (await db.query("select 1 from pg_locks where locktype = 'advisory'")).rows.length;
  const watched: Db = {
    async query(text, values) {
      if (/from account where|^begin|from statement where/.test(text)) held.push((await locks()) > 0);
      return db.query(text, values);
    },
  };
  await sync(watched, settings, async () => report(statement(number)));
  assert.deepEqual(held, [true, true, true, true]);
  await sync(db, settings, async () => 'bad');
  assert.equal(await locks(), 0);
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
      const db = new PGlite();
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
    return spawnSync(
      process.execPath,
      [
        '--import',
        `data:text/javascript,${encodeURIComponent(hook)}`,
        fileURLToPath(new URL('../src/main.ts', import.meta.url)),
        'sync',
        ...rest,
      ],
      { encoding: 'utf8', env: { ...process.env, ...settings, METRON_DATABASE_URL: 'ZQTEST' } },
    );
  };
  const good = run(report(statement(number)));
  assert.equal(good.stdout, '{"complete":1,"incomplete":1,"unknown":0,"differed":0,"failure":null}\n');
  assert.equal(good.status, 0);

  const bad = run(report(statement('ZQU4'), statement(number, '9000 ZQBAD')));
  const printed = bad.stdout + bad.stderr;
  for (const value of ['7000', '8000', '9000', 'ZQBAD', 'ZQAA', name, 'ZQPORTFOLIO', number, 'ZQU4', 'ZQTOKEN', key]) {
    assert.ok(!printed.includes(value), 'the command printed a private value');
  }
  assert.equal(printed, '{"complete":null,"incomplete":null,"unknown":null,"differed":null,"failure":"report"}\n');
  assert.equal(bad.status, 1);

  const wrong = run('', 'extra');
  assert.equal(
    wrong.stdout,
    '{"complete":null,"incomplete":null,"unknown":null,"differed":null,"failure":"arguments"}\n',
  );
  assert.equal(wrong.status, 1);
});

test('no call in src/brokers can place or change an order', () => {
  // The SDK's trading part, any order verb, and any request of our own that is not a plain GET.
  const changes =
    /\btrading(Api)?\b|\b(place|replace|cancel|change|modify|submit|create|preview)\w*Orders?\b|\b(method|body)\b\s*[:,}]|['"]axios|node:(https?|net|tls)\b/i;
  const { trading } = new Snaptrade({ auth: null });
  // The class that the SDK generates is the parent of the one it exports.
  const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(Object.getPrototypeOf(trading)));
  const orders = methods.filter((one) => /order/i.test(one) && !one.startsWith('get'));
  for (const call of [...orders, 'client.trading', "fetch(url, { method: 'POST' })"]) assert.match(call, changes);
  assert.ok(orders.length);

  const folder = new URL('../src/brokers/', import.meta.url);
  const files = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));
  assert.ok(files.length);
  for (const file of files) {
    const code = readFileSync(new URL(file, folder), 'utf8');
    assert.doesNotMatch(code, changes, file);
    for (const [address] of code.matchAll(/https?:\/\/[^'"`\s]+/g)) {
      assert.equal(address, 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/', file);
    }
  }
});
