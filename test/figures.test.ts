import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { choose } from '../src/core/choice.ts';
import type { NamedFigure } from '../src/core/compare.ts';
import { sample } from '../src/data/sample.ts';
import { calculate, type Row } from '../src/features/holdings/calculate.ts';
import { stockGroups } from '../src/features/holdings/groups/list.ts';
import { features } from '../src/features/list.ts';
import { figures } from '../src/jobs/figures.ts';
import type { Figure } from '../src/parts/table.tsx';

// What `source` gives without a time.
const evening = {
  ...sample,
  market: { ...sample.market, quotes: {}, indexQuote: null, now: '2029-12-31T23:00:00Z' },
};
const ofHoldings = features.filter((one) => one.name === 'holdings');
const key = ({ account, name, subject }: Omit<NamedFigure, 'portfolio' | 'value'>) =>
  JSON.stringify([account, name, subject]);

test('a figure of the holdings page is missing from the named figures, rounded, or under the wrong account', async () => {
  const lines = await figures(ofHoldings, 'ZQMAIN', evening);
  const found = new Map(lines.map((one) => [key(one), one]));
  function page(accounts: string[]) {
    const { holdings, history } = choose(sample.portfolio, accounts);
    return calculate({ ...evening, holdings, history });
  }
  const { sections, total, returns } = page([]);
  const seen: string[] = [];
  let numbers = 0;
  const filled = new Set<string>();
  function expect(account: string, name: string, subject: string | null, figure: Figure | undefined) {
    const line = found.get(key({ account, name, subject }));
    assert.ok(line && figure !== undefined, `${account} ${name} ${subject}`);
    assert.equal(line.value, typeof figure === 'number' ? figure : figure.value, `${account} ${name} ${subject}`);
    assert.equal(line.value === null && !line.reason, false);
    if (line.value !== null) numbers++;
    seen.push(key(line));
  }
  function expectRow(account: string, subject: string | null, row: Row) {
    expect(account, 'value', subject, row.value);
    expect(account, 'cost', subject, row.cost);
    expect(account, 'gain', subject, row.gain);
    expect(account, 'change.day', subject, row.dayChange);
  }
  expectRow('all', null, total);
  expect('all', 'cash', null, total.cash);
  for (const { span, value } of returns) expect('all', `return.${span}`, null, value);
  for (const { heading, rows } of sections) {
    expectRow(heading.name, null, heading);
    for (const row of rows) {
      if (row.name === 'Cash') expect(heading.name, 'cash', null, row.value);
      else {
        expectRow(heading.name, row.name, row);
        expect(heading.name, 'shares', row.name, row.shares);
        expect(heading.name, 'price', row.name, row.price);
        for (const { name, columns } of stockGroups) {
          for (const column of columns) {
            const figure = column.get(row);
            // An empty cell has no line, as the last comparison of all names shows.
            if (figure !== undefined) {
              const reason = typeof figure === 'number' ? undefined : figure.reason;
              const one = `${name}.${column.key}`.toLowerCase();
              expect(heading.name, one, row.name, figure);
              assert.equal(found.get(key({ account: heading.name, name: one, subject: row.name }))?.reason, reason);
              filled.add(name);
            }
          }
        }
      }
    }
    for (const { span, value } of page([heading.name]).returns) expect(heading.name, `return.${span}`, null, value);
  }
  assert.ok(numbers > 50);
  assert.deepEqual([...filled].sort(), ['Accounting', 'Leverage', 'Returns', 'Trading', 'Valuation']);
  assert.deepEqual([...found.keys()].sort(), seen.sort());
});

test('two columns of the groups get one name, so a comparison takes one for the other', () => {
  const names = stockGroups.flatMap((group) => group.columns.map(({ key }) => `${group.name}.${key}`.toLowerCase()));
  assert.ok(names.length > 25);
  assert.equal(new Set(names).size, names.length);
});

test('a return of the holdings alone passes for that of the account, whose own is left out', async () => {
  const [first = ''] = Object.keys(sample.portfolio.accounts);
  const evenings = sample.portfolio.accounts[first] ?? [];
  const last = evenings.at(-1);
  assert.ok(last);
  const accounts = { ...sample.portfolio.accounts, [first]: [...evenings.slice(0, -1), { ...last, cash: { USD: 1 } }] };
  const lines = await figures(ofHoldings, 'ZQMAIN', { ...evening, portfolio: { ...sample.portfolio, accounts } });
  const returns = lines.filter(({ account, name }) => account === first && /^return\..*month$/.test(name));
  assert.deepEqual(
    returns.map(({ name, value }) => [name, typeof value]),
    [
      ['return.holdings.month', 'number'],
      ['return.month', 'object'],
    ],
  );
  assert.match(returns[1]?.reason ?? '', /does not add up/);
});

test('one name stands for two figures, or a page for taxable accounts names figures of another account', async () => {
  const accounts: (string | null)[] = [];
  const line = { name: 'value', subject: null, value: 1 };
  const feature = (lines: (typeof line)[]) => ({
    accounts: 'taxable' as const,
    named: async () => ({
      default: (_: unknown, account: string | null) => {
        accounts.push(account);
        return lines;
      },
    }),
  });
  await figures([feature([line])], 'ZQMAIN', sample);
  const taxable = Object.entries(sample.portfolio.taxTypes).flatMap(([name, type]) => (type === 'taxable' ? name : []));
  assert.ok(taxable.length < Object.keys(sample.portfolio.taxTypes).length);
  assert.deepEqual(accounts, [null, ...taxable]);
  await assert.rejects(figures([feature([line, { ...line, value: 2 }])], 'ZQMAIN', sample), {
    message: 'Two figures have the same name',
  });
});

test('a command writes to the database, uses a quote or the clock, or leaves out what is unknown or wrong', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'figures-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'portfolio'));
  const days = ['2030-01-02', '2030-01-03'];
  for (const [symbol, closes] of Object.entries({ SPY: [90, 91], ZQA: [40, 50] })) {
    const nothing = [null, null];
    const columnData = [
      { name: 'day', data: days },
      { name: 'close', data: closes, type: 'DOUBLE' as const },
      ...['dividend', 'split', 'spin_off'].map((name) => ({ name, data: nothing, type: 'DOUBLE' as const })),
      { name: 'source', data: ['sample', 'sample'] },
    ];
    const collector = JSON.stringify({ currency: 'USD', first: days[0], last: days[1] });
    const bytes = parquetWriteBuffer({ columnData, kvMetadata: [{ key: 'collector', value: collector }] });
    writeFileSync(join(folder, `portfolio/${symbol}.parquet`), new Uint8Array(bytes));
  }
  writeFileSync(join(folder, 'quotes.json'), 'no quotes can be read');

  const account = { portfolio: 'ZQMAIN', taxType: null };
  const row = { symbol: 'ZQA', quantity: 1.5, cost: 60, currency: 'USD', value: null };
  const statement = {
    type: 'statement',
    source: 'file',
    day: days[1],
    account: { ...account, id: 'ZQ1', name: 'ZQ One' },
    holdings: { complete: true, rows: [row, { ...row, symbol: 'ZQNONE', cost: null }] },
    cash: [{ currency: 'USD', amount: 20 }],
    transactions: [],
    openLots: { complete: false, rows: [] },
    closedLots: [],
  };
  const other = { ...statement, account: { ...account, id: 'ZQ2', name: 'ZQ Two' } };
  const input = [
    statement,
    { ...other, holdings: { complete: true, rows: [] } },
    { type: 'evening', account: 'ZQ2', day: days[1], value: 0, cost: 0, cash: 20, shares: {} },
  ];
  // Start the real entry point with PGlite replacing only the connection factory. It refuses whatever writes.
  const resolve = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const source = `import { PGlite } from ${JSON.stringify(import.meta.resolve('@electric-sql/pglite'))};
    import { takeIn } from ${resolve('../src/store/take-in.ts')};
    import { upgrade } from ${resolve('../src/store/upgrade.ts')};
    import { parsers } from ${resolve('../src/store/db.ts?real')};
    export async function open() {
      const db = new PGlite({ parsers });
      await upgrade(db);
      await takeIn(db, ${JSON.stringify(input.map((one) => JSON.stringify(one)).join('\n'))});
      await db.exec('set default_transaction_read_only = on');
      return { query: db.query.bind(db), end: () => db.close() };
    }`;
  const hook = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      if (url === ${resolve('../src/store/db.ts')}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} };
      if (url === ${resolve('../src/features/list.ts')} && process.env.ZQFEATURES) {
        return { format: 'module', shortCircuit: true, source: process.env.ZQFEATURES };
      }
      return next(url, context);
    } });`;
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const args = ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, entry];
  const start = (command: string, options: string[], env = {}) =>
    spawnSync(process.execPath, [...args, command, '--market', folder, ...options], {
      encoding: 'utf8',
      env: { ...process.env, METRON_DATABASE_URL: 'ZQTEST', ...env },
    });
  const run = (...options: string[]) => start('figures', options);
  const { status, stdout, stderr } = run('--portfolio', 'ZQMAIN');
  const lines: NamedFigure[] = stdout
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  const unknown = lines.filter(({ value }) => value === null);
  assert.equal(stderr, `${JSON.stringify({ figures: lines.length, unknown: unknown.length })}\n`);
  assert.equal(status, 0);
  const ofStock = lines.filter(({ name }) =>
    stockGroups.some((group) => name.startsWith(`${group.name.toLowerCase()}.`)),
  );
  const today = ofStock.filter(({ name }) => name === 'returns.returntoday');
  assert.deepEqual(
    today.map(({ account, subject, value }) => [account, subject, value]),
    [
      ['ZQ One', 'ZQA', 0.25],
      ['ZQ One', 'ZQNONE', null],
    ],
  );
  // Of the other pages only that they are there.
  const elsewhere = /^(risk\.|attribution\.|gain\.|volatility|worst-|sharpe|sortino|return\.(money-weighted|year-of))/;
  assert.ok(lines.some(({ name }) => name === 'volatility.year'));
  const values = lines
    .filter((one) => !ofStock.includes(one) && !elsewhere.test(one.name))
    .map(({ account, name, subject, value }) => [account, name, subject, value].join(' '));
  assert.deepEqual(values, [
    'ZQ One cash  ',
    'ZQ One change.day  15',
    'ZQ One change.day ZQA 15',
    'ZQ One change.day ZQNONE ',
    'ZQ One cost  60',
    'ZQ One cost ZQA 60',
    'ZQ One cost ZQNONE ',
    'ZQ One gain  15',
    'ZQ One gain ZQA 15',
    'ZQ One gain ZQNONE ',
    'ZQ One price ZQA 50',
    'ZQ One price ZQNONE ',
    ...['month', 'twelve-months', 'year'].map((span) => `ZQ One return.${span}  `),
    'ZQ One shares ZQA 1.5',
    'ZQ One shares ZQNONE 1.5',
    'ZQ One value  75',
    'ZQ One value ZQA 75',
    'ZQ One value ZQNONE ',
    'ZQ Two cash  20',
    'ZQ Two change.day  ',
    'ZQ Two cost  ',
    'ZQ Two gain  ',
    ...['month', 'twelve-months', 'year'].map((span) => `ZQ Two return.${span}  `),
    'ZQ Two value  20',
    'all cash  20',
    'all change.day  15',
    'all cost  60',
    'all gain  15',
    'all income.left-out  0',
    ...['month', 'twelve-months', 'year'].map((span) => `all return.${span}  `),
    'all value  95',
  ]);
  assert.ok(lines.every(({ portfolio, value, reason }) => portfolio === 'ZQMAIN' && (value !== null || reason)));
  const none = run('--portfolio', 'ZQNOBODY');
  assert.deepEqual([none.status, none.stdout, none.stderr], [1, '', 'Error: figures reading the portfolio\n']);
  for (const wrong of [[], ['--portfolio='], ['--portfolio', 'ZQMAIN', '--market', 'ZQOTHER']]) {
    assert.equal(run(...wrong).stderr, 'Error: figures arguments\n');
  }

  const sums = start('adds-up', ['--portfolio', 'ZQMAIN']);
  assert.deepEqual([sums.status, sums.stderr], [0, '']);
  const { right, unknown: open, ...rest } = JSON.parse(sums.stdout);
  assert.deepEqual(rest, { wrong: 0, names: {} });
  assert.ok(right > 0 && open > 0);
  const wrong = `export const features = [{ name: 'zq', adds: async () => ({ default: () => [
    { name: 'one', total: 50, parts: [20, 20] }, { name: 'two', total: 40, parts: [20, 20] },
  ] }) }];`;
  const bad = start('adds-up', ['--portfolio', 'ZQMAIN'], { ZQFEATURES: wrong });
  assert.deepEqual(
    [bad.status, bad.stdout, bad.stderr],
    [1, '{"right":3,"wrong":3,"unknown":0,"names":{"zq.one":3}}\n', ''],
  );
  const second = start('second-way', ['--portfolio', 'ZQMAIN']);
  assert.deepEqual([second.status, second.stderr], [0, '']);
  assert.deepEqual(JSON.parse(second.stdout), {
    evenings: { same: 0, different: 0, unknown: 1 },
    ...Object.fromEntries(['month', 'year', 'twelveMonths'].map((span) => [span, 'unknown'])),
  });
  const empty = start('adds-up', ['--portfolio', 'ZQMAIN'], { ZQFEATURES: 'export const features = [];' });
  assert.deepEqual([empty.status, empty.stdout, empty.stderr], [1, '', 'Error: adds-up calculating\n']);
  const nobody = start('adds-up', ['--portfolio', 'ZQNOBODY']);
  assert.deepEqual([nobody.status, nobody.stdout, nobody.stderr], [1, '', 'Error: adds-up reading the portfolio\n']);
});
