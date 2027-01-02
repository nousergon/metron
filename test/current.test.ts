import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { type TestContext, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { buildSync } from 'esbuild';
import { type ColumnSource, parquetWriteBuffer } from 'hyparquet-writer';
import { renderToReadableStream } from 'react-dom/server';
import { choose } from '../src/core/choice.ts';
import { sample } from '../src/data/sample.ts';
import type { Evening, Statement } from '../src/data/statement.ts';
import { calculate } from '../src/features/holdings/calculate.ts';
import * as list from '../src/features/list.ts';
import { type Db, open, parsers } from '../src/store/db.ts';
import { takeIn } from '../src/store/take-in.ts';
import { upgrade } from '../src/store/upgrade.ts';
import { current } from '../src/web/portfolio.ts';
import { same } from './same.ts';

const url = 'postgres://zq:secret@127.0.0.1/zq';
type Prices = readonly { day: string; close: number; dividend?: number | null }[];

function prices(path: string, rows: Prices, currency: string) {
  const columnData: ColumnSource[] = [
    { name: 'day', data: rows.map(({ day }) => day) },
    { name: 'close', data: rows.map(({ close }) => close), type: 'DOUBLE' },
    { name: 'dividend', data: rows.map(({ dividend }) => dividend ?? null), type: 'DOUBLE' },
    ...['split', 'spin_off'].map((name) => ({ name, data: rows.map(() => null), type: 'DOUBLE' as const })),
    { name: 'source', data: rows.map(() => 'sample') },
  ];
  const bytes = parquetWriteBuffer({
    columnData,
    kvMetadata: [{ key: 'collector', value: JSON.stringify({ currency }) }],
  });
  writeFileSync(`${path}.parquet`, new Uint8Array(bytes));
}

/** The collector's folder with the market of the sample. */
function folder(t: TestContext) {
  const market = mkdtempSync(join(tmpdir(), 'current-'));
  t.after(() => rmSync(market, { recursive: true, force: true }));
  for (const name of ['portfolio', 'rates', 'filings']) mkdirSync(join(market, name));
  const currencies = new Map(sample.portfolio.holdings.map(({ symbol, currency }) => [symbol, currency]));
  for (const [symbol, rows] of Object.entries({ ...sample.market.histories, SPY: sample.market.indexHistory ?? [] })) {
    prices(join(market, 'portfolio', symbol), rows, currencies.get(symbol) ?? 'USD');
  }
  for (const [currency, rates] of Object.entries(sample.portfolio.ratesByDay)) {
    const rows = Object.entries(rates).map(([day, close]) => ({ day, close }));
    prices(join(market, 'rates', currency), rows, currency);
  }
  for (const [company, facts] of Object.entries(sample.reports)) {
    const columns = ['concept', 'unit', 'start', 'end', 'value', 'form', 'filed'] as const;
    const columnData = columns.map((name) => ({ name, data: (facts ?? []).map((fact) => fact[name] ?? null) }));
    writeFileSync(join(market, 'filings', `${company}.parquet`), new Uint8Array(parquetWriteBuffer({ columnData })));
  }
  const others = Object.fromEntries(Object.keys(sample.reports).map((symbol) => [symbol, symbol]));
  const symbols = Object.fromEntries(sample.portfolio.holdings.map((one) => [one.symbol, one]));
  for (const [name, content] of Object.entries({
    'filings.json': { others },
    'portfolio.json': { symbols },
    'quotes.json': { quotes: sample.market.quotes },
  })) {
    writeFileSync(join(market, name), JSON.stringify(content));
  }
  return market;
}

function* lines(): Generator<Statement | Evening> {
  const { accounts, holdings, transactions, taxTypes } = sample.portfolio;
  for (const [id, evenings] of Object.entries(accounts)) {
    const of = ({ account }: { account: string }) => account === id;
    yield {
      type: 'statement',
      source: 'file',
      day: sample.freshness.sharesAsOf[id as 'ZQ1'],
      account: { id, portfolio: 'ZQMAIN', name: id, taxType: taxTypes[id as 'ZQ1'] },
      holdings: {
        complete: true,
        rows: holdings.filter(of).map(({ symbol, quantity, cost, currency, ...one }) => {
          return { symbol, quantity, cost, currency, value: 'brokerValue' in one ? (one.brokerValue ?? null) : null };
        }),
      },
      cash: [],
      transactions: transactions
        .filter(of)
        .map((one, index) => ({ ...one, key: `ZQT${String(index).padStart(4, '0')}` })),
      openLots: { complete: false, rows: [] },
      closedLots: [],
    };
    for (const { day, holdings: value, cash, shares } of evenings) {
      const dollars = (cash?.USD ?? 0) + (cash?.SEK ?? 0) * 0.1;
      yield { type: 'evening', account: id, day, value, cost: null, cash: dollars, shares };
    }
  }
}

async function store(t: TestContext, input: Iterable<Statement | Evening>) {
  const db = new PGlite({ parsers });
  t.after(() => db.close());
  await upgrade(db);
  await takeIn(db, Array.from(input, (line) => JSON.stringify(line)).join('\n'));
  return db;
}

/** The settings, and a connection that counts whether it was closed. */
function served(db: Pick<PGlite, 'query'>, market: string) {
  const closed = { times: 0 };
  const connect = async () => ({
    query: db.query.bind(db) as Db['query'],
    end: async () => {
      closed.times += 1;
    },
  });
  return { closed, connect, settings: { METRON_DATABASE_URL: url, METRON_MARKET: market, METRON_PORTFOLIO: 'ZQMAIN' } };
}

test('the sample gives another result once it is stored and read again', async (t) => {
  const { connect, settings, closed } = served(await store(t, lines()), folder(t));
  const shown = await current(settings, undefined, connect);
  assert.ok(shown.data);
  assert.deepEqual([shown.isSample, closed.times], [false, 1]);
  const { portfolio, freshness } = sample;
  // A stored value has the day of the holdings that it came with.
  const holdings = portfolio.holdings.map((one) =>
    'brokerDay' in one ? { ...one, brokerDay: freshness.sharesAsOf[one.account as 'ZQ2'] } : one,
  );
  const [first, second] = [{ ...sample, portfolio: { ...portfolio, holdings } }, shown.data].map((data) => {
    const { holdings, history } = choose(data.portfolio, []);
    const { sections, total } = calculate({
      ...data,
      holdings,
      history,
      market: { ...data.market, now: sample.market.now },
    });
    return { sections, total };
  });
  assert.ok(first?.total);
  same(second, first);
});

test('five years of a hundred holdings take two seconds', async (t) => {
  const market = folder(t);
  const days = Array.from({ length: 1826 }, (_, i) => new Date(Date.UTC(2028, 0, 1 + i)).toISOString().slice(0, 10));
  const symbols = Array.from({ length: 100 }, (_, i) => `ZQ${i}`);
  const rows = days.map((day) => ({ day, close: 50 }));
  for (const symbol of [...symbols, 'SPY']) prices(join(market, 'portfolio', symbol), rows, 'USD');
  const [statement] = lines();
  assert.ok(statement?.type === 'statement');
  const { account } = statement;
  const held = symbols.map((symbol) => ({ symbol, quantity: 1, cost: 5, currency: 'USD', value: null }));
  const shares = Object.fromEntries(symbols.map((symbol) => [symbol, 1]));
  const db = await store(t, [
    { ...statement, holdings: { complete: true, rows: held } },
    ...days.map((day) => ({
      type: 'evening' as const,
      account: account.id,
      day,
      value: 5000,
      cost: null,
      cash: 50,
      shares,
    })),
  ]);
  const { connect, settings } = served(db, market);
  const started = performance.now();
  const shown = await current(settings, undefined, connect);
  assert.ok(shown.data);
  const { holdings, history } = choose(shown.data.portfolio, []);
  assert.equal(calculate({ ...shown.data, holdings, history }).total?.value, 5050);
  assert.ok(performance.now() - started < 2000);
});

test('a portfolio that cannot be read shows the sample, tells the address or leaves its connection open', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const broken = { query: () => Promise.reject(new Error(url)) };
  const { connect, settings, closed } = served(broken, folder(t));
  assert.equal((await current(settings, undefined, connect)).data, null);
  assert.equal(closed.times, 1);
  assert.equal((await current(settings, undefined, () => Promise.reject(new Error(url)))).data, null);
  for (const name of Object.keys(settings))
    assert.equal((await current({ ...settings, [name]: '' }, undefined, connect)).data, null);
  const said = log.mock.calls.map(({ arguments: [line] }) => JSON.parse(line));
  assert.deepEqual(new Set(said.map(({ outcome }) => outcome)), new Set(['failed']));
  assert.doesNotMatch(JSON.stringify(said), /secret|postgres/);
  assert.equal((await current({}, undefined, connect)).isSample, true);
});

test('a wrong METRON_FOLLOWS is ignored, or its text gets into the log', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const { connect, settings, closed } = served(await store(t, lines()), folder(t));
  const read = async (follows?: string) =>
    (await current({ ...settings, ...(follows !== undefined && { METRON_FOLLOWS: follows }) }, undefined, connect))
      .data;
  const good: [string | undefined, [string, string][]][] = [
    [undefined, []],
    ['ZQA=SPY', [['ZQA', 'SPY']]],
    [
      ' ZQA = SPY , ZQB=SPY ',
      [
        ['ZQA', 'SPY'],
        ['ZQB', 'SPY'],
      ],
    ],
    // Names that every object has are names like others.
    [
      'constructor=SPY,__proto__=QQQ',
      [
        ['constructor', 'SPY'],
        ['__proto__', 'QQQ'],
      ],
    ],
  ];
  for (const [text, pairs] of good) {
    const follows = (await read(text))?.follows;
    assert.ok(follows, text);
    assert.deepEqual(Object.entries(follows), pairs);
    assert.equal(Object.getPrototypeOf(follows), null);
  }
  const reads = closed.times;
  log.mock.resetCalls();
  const wrong = [
    ...['', ' ', 'ZQA', 'ZQA=SPY=QQQ', 'ZQA=SPY,', ',ZQA=SPY', 'ZQA=SPY,,ZQB=QQQ'],
    ...['=SPY', 'ZQA=', ' = SPY', 'ZQA= '],
    ...['ZQA=SPY,ZQA=QQQ', 'ZQA=SPY, ZQA =SPY', '__proto__=SPY,__proto__=SPY'],
    ...['ZQA=ZQA', 'ZQA= ZQA '],
    ...['ZQA=ZQB,ZQB=SPY', 'ZQB=SPY,ZQA=ZQB', 'ZQA=ZQB,ZQB=ZQA'],
  ];
  for (const text of wrong) assert.equal(await read(text), null, text);
  const said = log.mock.calls.map(({ arguments: [line] }) => JSON.parse(line));
  assert.deepEqual(
    said.map(({ outcome, setting }) => [outcome, setting]),
    wrong.map(() => ['failed', 'METRON_FOLLOWS']),
  );
  assert.doesNotMatch(JSON.stringify(said), /ZQ|SPY|QQQ/);
  assert.equal(closed.times, reads);
  assert.deepEqual(Object.keys((await current({})).data?.follows ?? { none: '' }), []);
});

test('a link loses the portfolio, or an address shows the holdings of another one', async (t) => {
  const [first] = lines();
  assert.ok(first?.type === 'statement');
  const [a, b] = first.holdings.rows;
  assert.ok(a && b);
  const other = { ...first, account: { ...first.account, id: 'ZQ9', portfolio: 'ZQ & Co' }, transactions: [] };
  const db = await store(t, [
    { ...first, holdings: { complete: true, rows: [a] } },
    { ...other, holdings: { complete: true, rows: [b] } },
  ]);
  const { connect, settings } = served(db, folder(t));
  const several = { ...settings, METRON_PORTFOLIO: 'ZQMAIN, ZQ & Co,ZQNONE' };
  // Next loads JSX and CSS in production; bundle the frame for Node as in holdings.test.ts.
  const bundle = buildSync({
    stdin: {
      contents: `export { default as Page } from './app/[feature]/page.tsx';
export { default as Holdings } from './src/features/holdings/page.tsx';
export { default as Holding } from './src/features/holding/page.tsx';`,
      resolveDir: process.cwd(),
    },
    bundle: true,
    packages: 'external',
    external: ['*/features/list.ts', '*/web/portfolio.ts'],
    platform: 'node',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    write: false,
  }).outputFiles[0]?.text;
  assert.ok(bundle);
  const load = createRequire(import.meta.url);
  const module = { exports: {} };
  let used = several;
  new Function('module', 'require', bundle)(module, (name: string) => {
    if (name.endsWith('/features/list.ts')) return list;
    if (name.endsWith('/web/portfolio.ts'))
      return { current: (_: unknown, wanted: unknown) => current(used, wanted, connect) };
    if (name === 'next/headers') return { cookies: async () => new Map() };
    return name === 'next/navigation' ? { useRouter: () => ({}) } : load(name);
  });
  const { Page, Holdings, Holding } = module.exports as {
    Page: typeof import('../app/[feature]/page.tsx').default;
    Holdings: typeof import('../src/features/holdings/page.tsx').default;
    Holding: typeof import('../src/features/holding/page.tsx').default;
  };
  for (const [name, page] of Object.entries({ holdings: Holdings, holding: Holding })) {
    const feature = list.findFeature(list.features, name);
    assert.ok(feature);
    t.mock.method(feature, 'page', async () => ({ default: page }));
  }
  async function visit(address: string) {
    const { pathname, searchParams } = new URL(address, 'http://zq.example/holdings');
    const page = await Page({
      params: Promise.resolve({ feature: pathname.slice(1) }),
      searchParams: Promise.resolve(Object.fromEntries(searchParams)),
    });
    const stream = await renderToReadableStream(page);
    await stream.allReady;
    const html = await text(stream);
    const [choice = '', ...rest] = html.match(/<nav aria-label="Portfolios".*?<\/nav>/) ?? [];
    assert.deepEqual(rest, []);
    const hrefs = (part: string) =>
      [...part.matchAll(/href="([^"]*)"/g)].map(([, href]) => href?.replaceAll('&amp;', '&') ?? '');
    return { html, choice: hrefs(choice), links: hrefs(html.replace(choice, '')) };
  }
  const named = 'portfolio=ZQ+%26+Co';
  const page = await visit(`?${named}&accounts=ZQ1&sort=value&direction=asc`);
  assert.match(page.html, new RegExp(`symbol=${b.symbol}`));
  assert.doesNotMatch(page.html, new RegExp(`symbol=${a.symbol}`));
  assert.deepEqual(page.choice, [
    '?sort=value&direction=asc',
    `?sort=value&direction=asc&${named}`,
    '?sort=value&direction=asc&portfolio=ZQNONE',
  ]);
  assert.ok(page.links.some((link) => link.startsWith('/holding?')));
  for (const link of page.links) assert.ok(link.includes(named), link);
  const holding = await visit(page.links.find((link) => link.startsWith('/holding?')) ?? '');
  assert.match(holding.html, new RegExp(b.symbol));
  for (const link of holding.links) assert.ok(link.includes(named), link);

  for (const address of ['/holdings', '?portfolio=ZQUNKNOWN']) {
    const { html, links } = await visit(address);
    assert.match(html, new RegExp(`symbol=${a.symbol}`));
    for (const link of links) assert.doesNotMatch(link, /portfolio=/);
  }
  const missing = await visit('?portfolio=ZQNONE');
  assert.match(missing.html, /The portfolio could not be read\./);
  assert.equal(missing.choice.length, 3);
  used = settings;
  assert.deepEqual((await visit('/holdings')).choice, []);

  const file = join(settings.METRON_MARKET, 'portfolio', 'SPY.parquet');
  for (const spoil of [
    () => prices(file.replace('.parquet', ''), [], 'USD'),
    () => writeFileSync(file, 'no prices'),
    () => rmSync(file),
  ]) {
    spoil();
    const { html } = await visit('/holdings');
    assert.match(html, /No prices of the market could be read\./);
    assert.doesNotMatch(html, /portfolio could not be read/);
  }
});

test('a page waits forever for a database that stops answering, or leaves its connection open', async (t) => {
  t.mock.method(console, 'log', () => {});
  let closed = () => {};
  const ended = new Promise<void>((resolve) => {
    closed = resolve;
  });
  // It lets everybody in, says that it is ready, and then nothing.
  const server = createServer((socket) => {
    socket.on('error', () => {}).on('close', closed);
    socket.once('data', () => socket.write(Buffer.from('R\0\0\0\x08\0\0\0\0Z\0\0\0\x05I', 'latin1')));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const settings = { METRON_DATABASE_URL: `postgres://zq@127.0.0.1:${port}/zq` };
  const rest = { METRON_MARKET: 'ZQFOLDER', METRON_PORTFOLIO: 'ZQMAIN' };
  const { data } = await current({ ...settings, ...rest }, undefined, (address) => open(address, 100));
  assert.equal(data, null);
  await ended;
});
