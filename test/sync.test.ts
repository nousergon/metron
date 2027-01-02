import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { accountId } from '../src/brokers/account-id.ts';
import { ExpiredTokenError } from '../src/brokers/flex-fetch.ts';
import type { connect } from '../src/brokers/snaptrade.ts';
import { failed, sync } from '../src/jobs/sync.ts';
import { type Db, parsers } from '../src/store/db.ts';
import { upgrade } from '../src/store/upgrade.ts';

const key = 'ZQ'.repeat(16);
const settings = { METRON_FLEX_TOKEN: 'ZQTOKEN', METRON_FLEX_QUERY: 'ZQQUERY', METRON_ACCOUNT_KEY: key };
const snaptradeSettings = {
  METRON_SNAPTRADE_CLIENT: 'ZQCLIENT',
  METRON_SNAPTRADE_KEY: 'ZQCONSUMER',
  METRON_SNAPTRADE_USER: 'ZQUSER',
  METRON_SNAPTRADE_SECRET: 'ZQSECRET',
};
const number = 'ZQU1';
const name = 'ZQ Private Name';

function statement(id: string, { day = '20300131', quantity = '2', fee = '-5' } = {}) {
  return `<FlexStatement accountId="${id}" toDate="${day}">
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
const addSnaptrade = (...ids: string[]) =>
  `insert into account (id, portfolio, name, tax_type, source) values ${ids
    .map((id) => `('${accountId(key, 'snaptrade', id)}', 'ZQPORTFOLIO', 'ZQ ${id}', 'deferred', 'snaptrade')`)
    .join()}`;

/** What SnapTrade answers to each call, for any account. */
function service(
  ids: string[],
  { quantity = '3', synced = new Date().toISOString() as string | null, unavailable = false, balances = 1 } = {},
) {
  const holdings = { initial_sync_completed: true, last_successful_sync: synced, holdings_unavailable: unavailable };
  const instrument = { kind: 'stock', symbol: 'ZQBB' };
  const date = '2030-01-02T12:00:00Z';
  const buy = { type: 'BUY', date, instrument, priced_in: { kind: 'cash', code: 'USD' }, id: 'ZQBUY' };
  return {
    listUserAccounts: ids.map((id) => ({ id, number: `${id}-NUMBER`, name: `${id}-NAME` })),
    getUserAccountDetails: {
      raw_type: 'Roth IRA',
      sync_status: { holdings, transactions: { initial_sync_completed: true } },
    },
    getAllAccountPositions: {
      results: [{ instrument, units: quantity, currency: 'USD', cost_basis: '4', price: '5' }],
    },
    getUserAccountBalance: Array(balances).fill({ currency: { code: 'USD' }, cash: 60 }),
    getAccountTransactions: {
      data: [{ ...buy, units: '3', amount: '-12', price: '4' }],
      pagination: { offset: 0, limit: 1000, total: 1 },
    },
  };
}

/** A client whose calls fail for the broken accounts. It remembers which accounts it was asked for. */
function client(answers: ReturnType<typeof service>, broken: string[] = []) {
  const asked = new Set<string>();
  const calls = Object.entries(answers).map(([call, data]) => [
    call,
    async ({ accountId }: { accountId?: string }) => {
      if (accountId) asked.add(accountId);
      if (accountId && broken.includes(accountId)) throw new Error('ZQBAD');
      return { data, status: 200 };
    },
  ]);
  const open = () => ({ accountInformation: Object.fromEntries(calls) }) as ReturnType<typeof connect>;
  return { asked, open };
}

async function database(t: TestContext) {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  await db.exec(addAccounts);
  return {
    db,
    run: async (...statements: string[]) => (await sync(db, settings, async () => report(...statements))).flex,
  };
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
    [2, 2, 2, 2],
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
  const reject = async (error: Error) => (await sync(db, settings, () => Promise.reject(error))).flex;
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

test('a corrected amount under a known key makes only its own account not complete', async (t) => {
  const { db, run } = await database(t);
  await run(statement(number), statement('ZQU2'));
  const before = await snapshot(db);
  const result = { complete: 1, incomplete: 1, unknown: 0, differed: 1, failure: null };
  assert.deepEqual(await run(statement(number, { fee: '-6' }), statement('ZQU2')), result);
  assert.deepEqual(await snapshot(db), before);
});

test('no other import can change an account between reading it and counting', async (t) => {
  const { db } = await database(t);
  const held: string[][] = [];
  const locked = async () => {
    const { rows } = await db.query<{ name: string }>(
      `select distinct name from unnest(array['sync', 'take-in']) name join pg_locks on locktype = 'advisory'
         and objid = (hashtext('metron.' || name)::bigint & 4294967295)::oid order by name`,
    );
    return rows.map(({ name }) => name);
  };
  const watched: Db = {
    async query(text, values) {
      if (/from account where|^begin|^select account, day from statement/.test(text)) held.push(await locked());
      return db.query(text, values);
    },
  };
  await sync(watched, settings, async () => {
    // Another run of the sync waits, so an older answer can't come after a newer one.
    assert.deepEqual(await locked(), ['sync']);
    return report(statement(number));
  });
  assert.deepEqual(held, Array(3).fill(['sync', 'take-in']));
  await sync(db, settings, async () => 'bad');
  assert.deepEqual(await locked(), []);
});

test('each source takes only its own accounts, and a second run adds nothing', async (t) => {
  const { db } = await database(t);
  await db.exec(addSnaptrade('ZQS1'));
  const [accounts] = await snapshot(db);
  // SnapTrade also shows the account that the table takes from Interactive Brokers, under an id of its own.
  const { asked, open } = client(service(['ZQS1', number]));
  const run = () => sync(db, { ...settings, ...snaptradeSettings }, async () => report(statement(number)), open);
  const expected = {
    flex: { complete: 1, incomplete: 1, unknown: 0, differed: 0, failure: null },
    snaptrade: { complete: 1, incomplete: 0, unknown: 1, differed: 0, failure: null },
  };
  assert.deepEqual(await run(), expected);
  assert.deepEqual([...asked], ['ZQS1']);
  const before = await snapshot(db);
  assert.deepEqual(before[0], accounts);
  const { rows } = await db.query('select account, symbol, quantity from holding order by symbol');
  assert.deepEqual(rows, [
    { account: accountId(key, 'flex', number), symbol: 'ZQAA', quantity: 2 },
    { account: accountId(key, 'snaptrade', 'ZQS1'), symbol: 'ZQBB', quantity: 3 },
  ]);
  assert.deepEqual(await run(), expected);
  assert.deepEqual(await snapshot(db), before);
});

test('a source or an account that fails does not stop the others and keeps its last holdings', async (t) => {
  const { db } = await database(t);
  await db.exec(addSnaptrade('ZQS1', 'ZQS2'));
  const all = { ...settings, ...snaptradeSettings };
  const ids = ['ZQS1', 'ZQS2'];
  const quantities = async () =>
    (
      await db.query<{ name: string; quantity: number }>(
        'select account.name, quantity from holding join account on account.id = account order by name',
      )
    ).rows.map(({ name, quantity }) => `${name} ${quantity}`);
  const good = async () => report(statement(number));
  const bad = () => Promise.reject(new Error('ZQBAD'));

  const noFlex = await sync(db, all, bad, client(service(ids)).open);
  assert.equal(noFlex.flex.failure, 'fetch');
  assert.deepEqual(noFlex.snaptrade, { complete: 2, incomplete: 0, unknown: 0, differed: 0, failure: null });

  const more = service(ids, { quantity: '4' });
  const oneBroken = await sync(db, all, good, client(more, ['ZQS2']).open);
  assert.equal(oneBroken.flex.failure, null);
  assert.deepEqual(oneBroken.snaptrade, { complete: 1, incomplete: 1, unknown: 0, differed: 0, failure: 'account' });
  const expected = [`${name} 2`, 'ZQ ZQS1 4', 'ZQ ZQS2 3'];
  assert.deepEqual(await quantities(), expected);

  const noService = await sync(db, all, good, () => assert.fail());
  assert.deepEqual(noService, { ...failed('fetch'), flex: oneBroken.flex });
  // An answer without a full list, or with two balances of one currency, can have the day of the stored one. It must
  // not take its place.
  const before = (await snapshot(db)).slice(0, 4);
  for (const state of [{ synced: null }, { unavailable: true }, { balances: 2 }]) {
    const old = await sync(db, all, good, client(service(ids, state)).open);
    assert.deepEqual(old.snaptrade, { complete: 0, incomplete: 2, unknown: 0, differed: 0, failure: null });
    assert.deepEqual((await snapshot(db)).slice(0, 4), before);
  }
  const gone = await sync(db, all, good, client(service([])).open);
  assert.deepEqual(gone.snaptrade, {
    complete: 0,
    incomplete: 2,
    unknown: 0,
    differed: 0,
    failure: 'no known account',
  });
  assert.deepEqual(await quantities(), expected);
});

test('a whole answer makes an account complete whose stored statement of that day lacks something', async (t) => {
  const { db } = await database(t);
  await db.exec(addSnaptrade('ZQS1'));
  const run = async () =>
    (
      await sync(
        db,
        { ...snaptradeSettings, METRON_ACCOUNT_KEY: key },
        () => assert.fail(),
        client(service(['ZQS1'])).open,
      )
    ).snaptrade;
  assert.partialDeepStrictEqual(await run(), { complete: 1, incomplete: 0 });
  // Another import brought the lots of that day, which SnapTrade never lists, without the cash or all holdings.
  for (const lacks of ['cash = null', 'holdings_complete = false']) {
    await db.exec(`update statement set lots_complete = true, cash = '{"USD":60}', holdings_complete = true`);
    await db.exec(`update statement set ${lacks}`);
    assert.partialDeepStrictEqual(await run(), { complete: 0, incomplete: 1 });
  }
});

test('SnapTrade is skipped without its settings, and fails with only some of them', async (t) => {
  const { db } = await database(t);
  const fetch = async () => report(statement(number));
  const open = () => assert.fail('SnapTrade was asked');
  assert.equal((await sync(db, settings, fetch, open)).snaptrade, 'skipped');
  for (const name of Object.keys(snaptradeSettings)) {
    const result = await sync(db, { ...settings, ...snaptradeSettings, [name]: undefined }, fetch, open);
    assert.equal(result.flex.failure, null);
    assert.deepEqual(result.snaptrade, failed('settings').snaptrade);
  }
});

test('a missing setting or a short key stops before the broker is asked', async () => {
  const db: Db = {
    async query(text) {
      assert.match(text, /advisory_(un)?lock/, 'the database was asked');
      return { rows: [] };
    },
  };
  const fetch = () => assert.fail('the broker was asked');
  for (const [METRON_ACCOUNT_KEY, failure] of [
    [undefined, 'settings'],
    [key.slice(1), 'short key'],
    ['😀'.repeat(16), 'short key'],
  ] as const) {
    const result = await sync(db, { ...settings, ...snaptradeSettings, METRON_ACCOUNT_KEY }, fetch, fetch);
    assert.deepEqual(result, failed(failure));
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
      await db.exec(${JSON.stringify(`${addAccounts}; ${addSnaptrade('ZQS1')}`)});
      return { query: db.query.bind(db), end: () => db.close() };
    }`;
  const run = (xml: string, answers: ReturnType<typeof service>, ...rest: string[]) => {
    const sdk = `const calls = Object.entries(${JSON.stringify(answers)});
      export class SnaptradeAuth { static commercialApiKey() {} }
      export class Snaptrade {
        accountInformation = Object.fromEntries(calls.map(([call, data]) => [call, async () => ({ data, status: 200 })]));
      }`;
    const hook = `import { registerHooks } from 'node:module';
      registerHooks({ load(url, context, next) {
        if (url === ${url('../src/store/db.ts')}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} };
        if (url === ${JSON.stringify(import.meta.resolve('snaptrade-typescript-sdk'))}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(sdk)} };
        return next(url, context);
      } });
      globalThis.fetch = async (url) => new Response(url.pathname.endsWith('/SendRequest')
        ? '<Response><Status>Success</Status><ReferenceCode>1</ReferenceCode></Response>'
        : ${JSON.stringify(xml)});`;
    const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
    const args = ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, entry, 'sync', ...rest];
    const env = { ...process.env, ...settings, ...snaptradeSettings, METRON_DATABASE_URL: 'ZQTEST' };
    const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8', env });
    return { status, printed: stdout + stderr };
  };
  assert.deepEqual(run(report(statement(number)), service(['ZQS1'])), {
    status: 0,
    printed:
      '{"flex":{"complete":1,"incomplete":1,"unknown":0,"differed":0,"failure":null},' +
      '"snaptrade":{"complete":1,"incomplete":0,"unknown":0,"differed":0,"failure":null}}\n',
  });

  const bad = run(
    report(statement('ZQU4'), statement(number, { quantity: '9000 ZQBAD' })),
    service(['ZQS1', 'ZQS9'], { quantity: '6000 ZQBAD' }),
  );
  const snaptradeValues = ['6000', 'ZQBB', 'ZQBUY', 'ZQS1', 'ZQS9', accountId(key, 'snaptrade', 'ZQS1')];
  const flexValues = ['7000', '8000', '9000', 'ZQBAD', 'ZQAA', name, 'ZQPORTFOLIO', number, 'ZQU4', key];
  for (const value of [...flexValues, ...snaptradeValues, 'ZQTOKEN', ...Object.values(snaptradeSettings)]) {
    assert.ok(!bad.printed.includes(value), 'the command printed a private value');
  }
  assert.deepEqual(bad, {
    status: 1,
    printed:
      '{"flex":{"complete":null,"incomplete":null,"unknown":null,"differed":null,"failure":"report"},' +
      '"snaptrade":{"complete":0,"incomplete":1,"unknown":1,"differed":0,"failure":"account"}}\n',
  });
  const half = run(report(statement(number)), service([]));
  assert.equal(half.status, 1, 'a failure of SnapTrade alone must fail the command');
  const extra = run('', service([]), 'extra');
  assert.deepEqual(extra, { status: 1, printed: `${JSON.stringify(failed('arguments'))}\n` });
});
