import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { savedQuotes } from '../src/data/market.ts';
import { source } from '../src/data/source.ts';
import type { Statement } from '../src/data/statement.ts';
import { calculate as accounts } from '../src/features/accounts/calculate.ts';
import { calculate as holding } from '../src/features/holding/calculate.ts';
import { calculate } from '../src/features/holdings/calculate.ts';
import { features } from '../src/features/list.ts';
import { calculate as tax } from '../src/features/tax/calculate.ts';
import type { Data } from '../src/features/types.ts';
import { figures, live } from '../src/jobs/figures.ts';
import type { StoredAccount } from '../src/store/portfolio.ts';
import { same } from './same.ts';

const days = ['2030-01-02', '2030-01-03'];
const now = '2030-01-03T20:00:00-05:00';

function prices(folder: string, path: string, closes: readonly number[], currency = 'USD', on = days) {
  const nothing = closes.map(() => null);
  const bytes = parquetWriteBuffer({
    columnData: [
      { name: 'day', data: on },
      { name: 'close', data: [...closes], type: 'DOUBLE' },
      ...['dividend', 'split', 'spin_off'].map((name) => ({ name, data: nothing, type: 'DOUBLE' as const })),
      { name: 'source', data: closes.map(() => 'sample') },
    ],
    kvMetadata: [{ key: 'collector', value: JSON.stringify({ currency, first: days[0], last: on.at(-1) }) }],
  });
  writeFileSync(join(folder, `${path}.parquet`), new Uint8Array(bytes));
}

function market(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'source-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  for (const name of ['portfolio', 'rates']) mkdirSync(join(folder, name));
  prices(folder, 'portfolio/SPY', [90, 91]);
  prices(folder, 'portfolio/ZQA', [40, 50]);
  prices(folder, 'portfolio/ZQC', [200, 300], 'SEK');
  prices(folder, 'portfolio/ZQOLD', [7, 8]);
  prices(folder, 'rates/SEK', [0.2, 0.1]);
  const about = { kind: 'stock', sector: null, currency: 'USD', last: days[1] };
  const symbols = { ZQA: { ...about, name: 'ZQ Alpha' }, ZQE: { ...about, name: 'ZQ Fund', kind: 'fund' } };
  writeFileSync(join(folder, 'portfolio.json'), JSON.stringify({ symbols }));
  return folder;
}

type Row = Statement['holdings']['rows'][number];
const row = (symbol: string, quantity: number, more: Partial<Row> = {}): Row => ({
  symbol,
  quantity,
  cost: null,
  currency: 'USD',
  value: null,
  ...more,
});

function account(id: string, name: string, rows: Row[], transactions: Statement['transactions'] = []): StoredAccount {
  const stored = { id, portfolio: 'ZQMAIN', name, taxType: null };
  return {
    account: stored,
    statement: {
      type: 'statement',
      source: 'file',
      day: '2030-01-03',
      account: stored,
      holdings: { complete: true, rows },
      cash: null,
      transactions,
      openLots: { complete: false, rows: [] },
      closedLots: [],
    },
    holdingsDay: '2030-01-03',
    counted: transactions.map((one) => ({ ...one, date: '2030-01-03' })),
    evenings: [
      { day: '2030-01-02', holdings: 90, cash: 10, shares: {} },
      { day: '2030-01-03', holdings: null, cash: 20, shares: null },
    ],
  };
}

test('a stored holding gets a wrong value, or none, on the holdings page', async (t) => {
  const sale = { account: 'ZQ1', date: '2030-01-02', currency: 'USD', kind: 'sell', quantity: 1, price: 7 } as const;
  const stored = [
    account(
      'ZQ1',
      'ZQ One, old',
      [row('ZQA', 2), row('ZQE', 4, { value: 100 }), row('ZQC', 3, { currency: 'SEK' }), row('ZQ 4/5', 1)],
      [{ ...sale, key: 'ZQT1', symbol: 'ZQOLD' }],
    ),
    account('ZQ2', 'ZQ Two', [row('ZQA', 1)]),
    { ...account('ZQ3', 'ZQ Two', []), statement: null, holdingsDay: null, evenings: [] },
  ];
  const data: Data = await source(stored, { market: market(t), now });
  const { sections, unknown } = calculate(data);
  assert.deepEqual(unknown, ['ZQ Two 2']);
  same(
    sections.map(({ heading, rows }) => [heading.name, rows.map(({ name, value }) => [name, value])]),
    [
      [
        'ZQ One  old',
        [
          ['ZQA', 100],
          ['ZQE', 100],
          ['ZQC', 90],
          ['ZQ 4/5', { value: null, reason: 'Price unavailable.' }],
          ['Cash', 20],
        ],
      ],
      [
        'ZQ Two',
        [
          ['ZQA', 50],
          ['Cash', 20],
        ],
      ],
    ],
  );
  same(sections[0]?.rows[1], { description: 'ZQ Fund', kind: 'fund', note: 'Broker price' });
  assert.equal(data.market.histories?.ZQOLD?.at(-1)?.close, 8);
  assert.deepEqual(data.portfolio.accounts['ZQ Two']?.[0]?.cash, { USD: 10 });
  assert.equal(data.history.transactions[0]?.date, '2030-01-03');
  assert.equal(data.portfolio.transactions[0]?.date, '2030-01-02');
  assert.equal(data.portfolio.members, null);
  assert.deepEqual({ ...data.reports }, { ZQA: null, ZQC: null });
  assert.deepEqual(data.freshness.tradingDays, days);
  assert.deepEqual({ ...data.freshness.sharesAsOf }, { 'ZQ One  old': '2030-01-03', 'ZQ Two': '2030-01-03' });
});

test('two listings of one symbol are valued at the price of one', async (t) => {
  const folder = market(t);
  const quote = { last: 400, at: now, day: '2030-01-03', previous: 300, previous_day: days[0], currency: 'SEK' };
  writeFileSync(join(folder, 'quotes.json'), JSON.stringify({ quotes: { ZQC: quote } }));
  const first = account('ZQ1', 'ZQ One', [row('ZQC', 2, { currency: 'SEK' })]);
  const other = { account: 'ZQ2', key: 'ZQT1', date: '2030-01-02', symbol: 'ZQC', currency: 'USD' } as const;
  const held = { ...row('ZQC', 2, { value: 70 }), acquired: null };
  const lots = account('ZQ2', 'ZQ Two', []);
  assert.ok(lots.statement);
  async function seen(second: StoredAccount) {
    const { market, reports, ...rest } = await source([first, second], { market: folder, now });
    const known = [market.closes, market.histories, market.quotes, reports].map((one) =>
      Object.hasOwn(one ?? {}, 'ZQC'),
    );
    const { sections } = calculate({ market, reports, ...rest });
    return { known, values: sections.map(({ rows }) => rows.slice(0, -1).map(({ value }) => value)) };
  }
  const none = { value: null, reason: 'Price unavailable.' };
  const known = [false, false, false, false];
  same(await seen(account('ZQ2', 'ZQ Two', [held])), { known, values: [[none], [70]] });
  for (const second of [
    account('ZQ2', 'ZQ Two', [], [{ ...other, kind: 'sell', quantity: 1, price: 7 }]),
    { ...lots, statement: { ...lots.statement, openLots: { complete: true, rows: [held] } } },
    {
      ...lots,
      statement: { ...lots.statement, closedLots: [{ ...held, key: 'ZQL1', closed: '2030-01-02', proceeds: null }] },
    },
  ]) {
    same(await seen(second), { known, values: [[none], []] });
  }
  const paid = account('ZQ2', 'ZQ Two', [], [{ ...other, kind: 'dividend', amount: 5 }]);
  same(await seen(paid), { known: [true, true, true, true], values: [[60], []] });
});

test('an index fund held in another currency lends its price to the dollar row of the fund', async (t) => {
  const folder = market(t);
  prices(folder, 'portfolio/DIA', [60, 70], 'SEK');
  const stored = [account('ZQ1', 'ZQ One', [row('DIA', 1, { currency: 'SEK' })])];
  const { funds } = calculate(await source(stored, { market: folder, now }));
  same(funds.find(({ name }) => name === 'DIA')?.price, { value: null });
});

test('a list of transactions goes back in time where the next account begins', async (t) => {
  const paid = { account: 'ZQ1', kind: 'deposit', currency: 'USD', amount: 5 } as const;
  const stored = ['ZQ1', 'ZQ2'].map((id) => {
    const rows = ['2030-01-02', '2030-01-03'].map((date) => ({ ...paid, key: `${id} ${date}`, date }));
    return { ...account(id, id, [], rows), counted: rows };
  });
  const { portfolio } = await source(stored, { market: market(t), now });
  const order = ['ZQ1 2030-01-02', 'ZQ2 2030-01-02', 'ZQ1 2030-01-03', 'ZQ2 2030-01-03'];
  for (const list of [portfolio.transactions, portfolio.counted])
    same(
      list,
      order.map((key) => ({ key })),
    );
});

test('the file of a symbol that nobody holds keeps the portfolio from loading', async (t) => {
  const folder = market(t);
  const quote = { last: 60, at: now, day: '2030-01-04', previous: 50, previous_day: days[1], currency: 'USD' };
  writeFileSync(join(folder, 'quotes.json'), JSON.stringify({ quotes: { ZQA: quote, ZQBAD: quote } }));
  writeFileSync(join(folder, 'portfolio/ZQBAD.parquet'), 'ZQ');
  const data = await source([account('ZQ1', 'ZQ One', [row('ZQA', 1)])], { market: folder, now });
  assert.deepEqual(Object.keys(data.market.quotes ?? {}), ['ZQA']);
});

test('a symbol or an account named like a property of every object breaks a page or counts as known', async (t) => {
  const names = ['constructor', '__proto__'];
  const rows = names.map((name) => row(name, 1));
  const unread = { ...account('ZQ2', 'constructor', []), statement: null, holdingsDay: null };
  const data = await source([account('ZQ1', 'ZQ One', rows), unread], { market: market(t), now });
  const unknown = { value: null, reason: 'Price unavailable.' };
  assert.deepEqual(
    calculate(data).sections[0]?.rows.map(({ value }) => value),
    [unknown, unknown, 20],
  );
  for (const symbol of names) assert.deepEqual(holding(data, { symbol })?.accounts[0]?.value, unknown);
  same(accounts(data).accounts[1]?.value, { value: null, reason: 'Shares unavailable.' });
});

test('a dividend is taxed in the year in which it counts for returns, or at a rate that cannot be', async (t) => {
  const folder = market(t);
  const paid = { account: 'ZQ1', kind: 'dividend', symbol: 'ZQC', amount: 50 } as const;
  const dividends = [
    { ...paid, key: 'ZQT1', date: '2029-12-31', currency: 'USD' },
    { ...paid, key: 'ZQT2', date: '2030-01-03', currency: 'SEK' },
  ];
  const one = account('ZQ1', 'ZQ One', [], dividends);
  const stored = [{ ...one, counted: one.counted.slice(0, 1) }];
  async function income() {
    const data = await source(stored, { market: folder, now });
    const { years, leftOut } = tax(data);
    return { leftOut, years: years.map(({ year, dividends }) => `${year}: ${dividends}`) };
  }
  assert.deepEqual(await income(), { leftOut: 0, years: ['2030: 5', '2029: 50'] });
  for (const bad of [0, -0.1, 1]) {
    prices(folder, 'rates/SEK', [bad, bad]);
    assert.deepEqual(await income(), { leftOut: 1, years: ['2029: 50'] });
  }
});

test('a folder without SPY gives pages without a trading calendar', async (t) => {
  const folder = market(t);
  rmSync(join(folder, 'portfolio/SPY.parquet'));
  await assert.rejects(source([account('ZQ1', 'ZQ One', [])], { market: folder, now }), /Missing prices of the index/);
});

test('figures of an evening use a later price, rate, trade or evening, or holdings that are not those of that day', async (t) => {
  const folder = market(t);
  const buy = {
    kind: 'buy',
    symbol: 'ZQC',
    quantity: 1,
    price: 2,
    amount: -2,
    currency: 'SEK',
    key: 'ZQ',
    date: days[0],
  };
  const trades = [buy as Statement['transactions'][number]];
  const stored = account('ZQ1', 'ZQ One', [row('ZQC', 1, { currency: 'SEK' })], trades);
  const before = await source([stored], { market: folder });
  const later = '2030-01-04';
  for (const [path, closes, currency] of [
    ['portfolio/ZQC', [200, 300, 500], 'SEK'],
    ['rates/SEK', [0.2, 0.1, 0.5], 'USD'],
  ] as const) {
    prices(folder, path, closes, currency, [...days, later]);
  }
  writeFileSync(join(folder, 'quotes.json'), 'no quotes can be read');
  const { statement } = stored;
  assert.ok(statement);
  const transactions = [...trades, ...trades.map((one) => ({ ...one, key: 'ZQLATER', date: later }))];
  const grown = {
    ...stored,
    statement: { ...statement, transactions },
    counted: [...stored.counted, ...transactions.slice(1)],
    evenings: [...stored.evenings, { day: later, holdings: 90, cash: 50, shares: {} }],
  };
  assert.deepEqual(await source([grown], { market: folder }), before);
  for (const wrong of [
    { ...stored, holdingsDay: later },
    { ...stored, statement: null },
    { ...stored, statement: { ...statement, holdings: { ...statement.holdings, complete: false } } },
  ]) {
    await assert.rejects(source([stored, wrong], { market: folder }), /incomplete or newer than the day of the prices/);
  }
});

test('live figures change once the day is over, take a close for a live price, or follow the clock', async (t) => {
  const folder = market(t);
  const today = '2030-01-04';
  const file = join(folder, 'saved.json');
  const quote = { day: today, at: `${today}T15:00:00Z`, previous: 20, previous_day: days[1], currency: 'USD' };
  const quotes = {
    SPY: { ...quote, last: 92, previous: 91 },
    ZQA: { ...quote, last: 22, at: `${today}T10:05:00-05:00` },
  };
  const write = (content: unknown) => writeFileSync(file, JSON.stringify(content));
  write({ quotes });
  prices(folder, 'portfolio/ZQA', [15, 20]);
  const held = account('ZQ1', 'ZQ One', [row('ZQA', 3), row('ZQOLD', 1)]);
  const evening = { value: 68, holdings: 68, cost: null, cash: 10, shares: {} };
  held.evenings = [{ ...evening, day: '2030-01-03' }];
  const make = async () => {
    const saved = await savedQuotes(file);
    return { saved, lines: live(await figures(features, 'ZQMAIN', await source([held], { market: folder, saved }))) };
  };
  const first = await make();
  assert.equal(first.saved.now, '2030-01-04T15:05:00.000Z');
  const ofOne = first.lines.filter((one) => one.account === 'ZQ One');
  assert.deepEqual(
    ofOne.map(({ name, subject, value }) => [name, subject, value]),
    [
      ['live.change.day', null, 6],
      ['live.change.day', 'ZQA', 6],
      ['live.change.day', 'ZQOLD', null],
      ['live.price', 'ZQA', 22],
      ['live.price', 'ZQOLD', 8],
      ['live.value', null, 84],
      ['live.value', 'ZQA', 66],
      ['live.value', 'ZQOLD', 8],
    ],
  );
  assert.equal(ofOne[2]?.reason, 'Day change unavailable.');
  // The closes of that day and the next, and the evening.
  for (const symbol of ['SPY', 'ZQA', 'ZQOLD']) {
    prices(folder, `portfolio/${symbol}`, [15, symbol === 'ZQOLD' ? 8 : 20, 30, 40], 'USD', [
      ...days,
      today,
      '2030-01-07',
    ]);
  }
  held.evenings = [...held.evenings, { ...evening, day: today, cash: 70 }];
  assert.deepEqual(await make(), first);

  const { ZQA: one } = quotes;
  for (const bad of [
    {},
    { quotes: {} },
    { quotes: { ZQA: { ...one, at: null } } },
    { quotes: { ZQA: { ...one, at: '2030-01-04T10:00:00' } } },
    { quotes: { ZQA: { ...one, at: '2030-01-03T10:00:00Z' } } },
    { quotes: { ...quotes, ZQA: { ...one, day: '2030-01-03' } } },
    { quotes: { ...quotes, ZQA: { ...one, last: null } } },
  ]) {
    write(bad);
    await assert.rejects(savedQuotes(file), JSON.stringify(bad));
  }
  await assert.rejects(savedQuotes(join(folder, 'none.json')));
  write({ quotes: { ZQA: one } });
  await assert.rejects(make(), { message: 'The quotes lack the index' });
});
