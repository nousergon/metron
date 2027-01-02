import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { heldSymbols } from '../src/core/held-symbols.ts';
import { readHeldSymbols } from '../src/jobs/held-symbols.ts';
import { parsers } from '../src/store/db.ts';
import { takeIn } from '../src/store/take-in.ts';
import { upgrade } from '../src/store/upgrade.ts';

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

test('an account whose newest statement is incomplete loses its symbols', async (t) => {
  const db = await database(t);
  await takeIn(db, [statement('ZQONE', ['ZQA USD']), statement('ZQTWO', ['ZQB.ST SEK'])].join('\n'));
  await takeIn(db, statement('ZQTWO', [], { complete: false, day: '2030-02-01' }));
  const { list, counts } = await readHeldSymbols(db);
  assert.deepEqual(list.tickers, ['ZQA', 'ZQB']);
  assert.deepEqual(counts, { symbols: 2, currencies: 1, leftOut: 0 });
});

test('a portfolio of bonds alone loses the rates of its currencies', async (t) => {
  const db = await database(t);
  await takeIn(db, statement('ZQONE', ['ZQBOND 5 EUR']));
  assert.deepEqual(await readHeldSymbols(db), {
    list: { holdings: [], currencies: ['EUR'], tickers: [] },
    counts: { symbols: 0, currencies: 1, leftOut: 1 },
  });
});

test('without holdings an empty list stops all prices, or the log names a symbol or an account', () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const run = (held: string[], ...rest: string[]) => {
    // Run the real entry point with only its connection replaced. It can't change anything.
    const source = `import { PGlite } from ${JSON.stringify(import.meta.resolve('@electric-sql/pglite'))};
      import { upgrade } from ${url('../src/store/upgrade.ts')};
      import { takeIn } from ${url('../src/store/take-in.ts')};
      export async function open() {
        const db = new PGlite();
        await upgrade(db);
        await takeIn(db, ${JSON.stringify(statement('ZQONE', held))});
        await db.exec('set default_transaction_read_only = on');
        return { query: db.query.bind(db), end: () => db.close() };
      }`;
    const hook = `import { registerHooks } from 'node:module';
      registerHooks({ load(url, context, next) {
        if (url === ${url('../src/store/db.ts')}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} };
        return next(url, context);
      } });`;
    const args = ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, entry, 'held-symbols', ...rest];
    const env = { ...process.env, METRON_DATABASE_URL: 'ZQTEST' };
    const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8', env });
    return { status, stdout, stderr };
  };
  assert.deepEqual(run(['ZQA USD', 'ZQBOND 5 EUR']), {
    status: 0,
    stdout: '{"holdings":[{"yf_symbol":"ZQA","currency":"USD"}],"currencies":["EUR"],"tickers":["ZQA"]}\n',
    stderr: '{"symbols":1,"currencies":1,"leftOut":1}\n',
  });
  assert.deepEqual(run([]), { status: 1, stdout: '', stderr: 'Error: held-symbols reading the holdings\n' });
  const market = run([], '--market', 'ZQFOLDER');
  assert.deepEqual(market, { status: 1, stdout: '', stderr: 'Error: held-symbols arguments\n' });
});
