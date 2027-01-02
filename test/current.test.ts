import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { type ColumnSource, parquetWriteBuffer } from 'hyparquet-writer';
import { choose } from '../src/core/choice.ts';
import { sample } from '../src/data/sample.ts';
import type { Evening, Statement } from '../src/data/statement.ts';
import { calculate } from '../src/features/holdings/calculate.ts';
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
  const shown = await current(settings, connect);
  assert.ok(shown);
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
  const shown = await current(settings, connect);
  assert.ok(shown);
  const { holdings, history } = choose(shown.data.portfolio, []);
  assert.equal(calculate({ ...shown.data, holdings, history }).total?.value, 5050);
  assert.ok(performance.now() - started < 2000);
});

test('a portfolio that cannot be read shows the sample, tells the address or leaves its connection open', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const broken = { query: () => Promise.reject(new Error(url)) };
  const { connect, settings, closed } = served(broken, folder(t));
  assert.equal(await current(settings, connect), null);
  assert.equal(closed.times, 1);
  assert.equal(await current(settings, () => Promise.reject(new Error(url))), null);
  for (const name of Object.keys(settings)) assert.equal(await current({ ...settings, [name]: '' }, connect), null);
  const said = log.mock.calls.map(({ arguments: [line] }) => JSON.parse(line));
  assert.deepEqual(new Set(said.map(({ outcome }) => outcome)), new Set(['failed']));
  assert.doesNotMatch(JSON.stringify(said), /secret|postgres/);
  assert.equal((await current({}, connect))?.isSample, true);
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
  assert.equal(await current({ ...settings, ...rest }, (address) => open(address, 100)), null);
  await ended;
});
