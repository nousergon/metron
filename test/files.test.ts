import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, chownSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { heldSymbols } from '../src/core/held-symbols.ts';
import { writeFiles } from '../src/jobs/files.ts';
import { parsers } from '../src/store/db.ts';
import { takeIn } from '../src/store/take-in.ts';
import { upgrade } from '../src/store/upgrade.ts';

const name = 'holdings_universe.json';

/** `held` is such as "ZQA USD". */
function rows(...held: string[]) {
  return held.map((one) => {
    const [symbol = '', currency = ''] = one.split(/ (?=\S+$)/);
    return { symbol, currency, quantity: 2, cost: 20, value: 30 };
  });
}

function statement(id: string, held: string[], { complete = true, day = '2030-01-31' } = {}) {
  return JSON.stringify({
    type: 'statement',
    source: 'file',
    day,
    account: { id, portfolio: `${id}-PORTFOLIO`, name: 'ZQ Private Name', taxType: null },
    holdings: { complete, rows: complete ? rows(...held) : [] },
    openLots: { complete: false, rows: [] },
    cash: null,
    transactions: [],
    closedLots: [],
  });
}

function directory(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'files-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return { folder, read: () => readFileSync(join(folder, name), 'utf8') };
}

async function database(t: TestContext) {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  return db;
}

test('a held symbol is missing, or is there twice, in the form that the collectors read', () => {
  assert.deepEqual(heldSymbols(rows('ZQB.ST SEK', 'ZQA USD', 'ZQA USD')), {
    list: {
      holdings: [
        { yf_symbol: 'ZQA', currency: 'USD' },
        { yf_symbol: 'ZQB.ST', currency: 'SEK' },
      ],
      currencies: ['SEK'],
      tickers: ['ZQA', 'ZQB'],
    },
    leftOut: 0,
  });
  const { list } = heldSymbols(rows('ZQA.PA EUR', 'ZQA USD', 'ZQ-B USD', 'ZQC.ABC USD'));
  assert.equal(list.holdings.length, 4);
  assert.deepEqual(list.tickers, ['ZQ-B', 'ZQA', 'ZQC.ABC']);
});

test('a bond, an option or a holding of no shares is asked for as a price file', () => {
  const held = rows('ZQBOND 5 EUR', 'ZQ/OPTION USD', 'ZQA USD', 'ZQNONE SEK');
  const last = held.at(-1);
  assert.ok(last);
  last.quantity = 0;
  const holdings = [{ yf_symbol: 'ZQA', currency: 'USD' }];
  // The value of the bond needs the rate of its currency.
  assert.deepEqual(heldSymbols(held), { list: { holdings, currencies: ['EUR'], tickers: ['ZQA'] }, leftOut: 2 });
});

test('an account whose newest statement is incomplete loses its symbols, or two runs write two files', async (t) => {
  const db = await database(t);
  const { folder, read } = directory(t);
  await takeIn(db, [statement('ZQONE', ['ZQA USD']), statement('ZQTWO', ['ZQB.ST SEK'])].join('\n'));
  await takeIn(db, statement('ZQTWO', [], { complete: false, day: '2030-02-01' }));
  assert.deepEqual(await writeFiles(db, folder), { symbols: 2, currencies: 1, leftOut: 0 });
  const first = read();
  assert.match(first, /"ZQB\.ST"/);
  await writeFiles(db, folder);
  assert.equal(read(), first);
  assert.deepEqual(readdirSync(folder), [name]);
});

test('no holdings, or a write that stops halfway, destroys the file that the collectors have', async (t) => {
  const db = await database(t);
  const { folder, read } = directory(t);
  await writeFile(join(folder, name), 'old');
  await assert.rejects(writeFiles(db, folder), { message: 'Error: files no holdings' });
  await takeIn(db, statement('ZQONE', ['ZQA USD']));
  const halfway: typeof writeFile = async (path, text) => {
    assert.ok(typeof text === 'string');
    await writeFile(path, text.slice(0, 9));
    throw new Error('ZQA');
  };
  await assert.rejects(writeFiles(db, folder, halfway), { message: `Error: files writing ${name}` });
  assert.equal(read(), 'old');
  assert.deepEqual(readdirSync(folder), [name]);
});

test('a portfolio of bonds alone loses the rates of its currencies', async (t) => {
  const db = await database(t);
  const { folder, read } = directory(t);
  await takeIn(db, statement('ZQONE', ['ZQBOND 5 EUR']));
  assert.deepEqual(await writeFiles(db, folder), { symbols: 0, currencies: 1, leftOut: 1 });
  assert.deepEqual(JSON.parse(read()), { holdings: [], currencies: ['EUR'], tickers: [] });
});

test('everybody on the server can read the holdings, or a reader that the owner let in is shut out', async (t) => {
  const db = await database(t);
  const { folder } = directory(t);
  const path = join(folder, name);
  await takeIn(db, statement('ZQONE', ['ZQA USD']));
  const modes: number[] = [];
  const mode = (file: string) => statSync(file).mode & 0o777;
  const watched: typeof writeFile = async (file, ...rest) => {
    await writeFile(file, ...rest);
    assert.ok(typeof file === 'string');
    modes.push(mode(file));
  };
  await writeFiles(db, folder, watched);
  modes.push(mode(path));
  // Only root may give a file to a group that it isn't in.
  const group = process.getuid?.() === 0 ? 4321 : (process.getgroups?.().at(-1) ?? 0);
  chownSync(path, statSync(path).uid, group);
  chmodSync(path, 0o640);
  // A run that was cut off left its file open to everybody.
  writeFileSync(`${path}.new`, 'old', { mode: 0o644 });
  await writeFiles(db, folder, watched);
  modes.push(mode(path));
  assert.deepEqual(modes, [0o600, 0o600, 0o640, 0o640]);
  assert.equal(statSync(path).gid, group);
  assert.deepEqual(readdirSync(folder), [name]);
});

test('an import between the reading and the writing of a slow run leaves an old list', async (t) => {
  const db = await database(t);
  const { folder } = directory(t);
  await takeIn(db, statement('ZQONE', ['ZQA USD']));
  const held: unknown[] = [];
  const count = async () => {
    const { rows } = await db.query<{ count: number }>(
      "select count(*)::int as count from pg_locks where locktype = 'advisory' and granted",
    );
    held.push(rows[0]?.count);
  };
  await writeFiles(db, folder, async (...args) => {
    await count();
    await writeFile(...args);
  });
  await count();
  assert.deepEqual(held, [1, 0]);
});

test('the command prints a symbol or an account', (t) => {
  const { folder, read } = directory(t);
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  // Run the real entry point with only its connection replaced.
  const source = `import { PGlite } from ${JSON.stringify(import.meta.resolve('@electric-sql/pglite'))};
    import { upgrade } from ${url('../src/store/upgrade.ts')};
    import { takeIn } from ${url('../src/store/take-in.ts')};
    export async function open() {
      const db = new PGlite();
      await upgrade(db);
      await takeIn(db, ${JSON.stringify(statement('ZQONE', ['ZQA USD', 'ZQBOND 5 EUR']))});
      return { query: db.query.bind(db), end: () => db.close() };
    }`;
  const hook = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      if (url === ${url('../src/store/db.ts')}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} };
      return next(url, context);
    } });`;
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const run = (...rest: string[]) => {
    const args = ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, entry, 'files', ...rest];
    const env = { ...process.env, METRON_DATABASE_URL: 'ZQTEST' };
    const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8', env });
    return { status, stdout, stderr };
  };
  assert.deepEqual(run('--folder', folder), {
    status: 0,
    stdout: '{"symbols":1,"currencies":1,"leftOut":1}\n',
    stderr: '',
  });
  assert.match(read(), /"ZQA"/);
  const missing = run('--folder', join(folder, 'ZQMISSING'));
  assert.deepEqual(missing, { status: 1, stdout: '', stderr: `Error: files writing ${name}\n` });
  assert.deepEqual(run('--market', folder), { status: 1, stdout: '', stderr: 'Error: files arguments\n' });
});
