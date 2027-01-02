import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { source } from '../src/data/source.ts';
import type { Statement } from '../src/data/statement.ts';
import { calculate as accounts } from '../src/features/accounts/calculate.ts';
import { calculate as holding } from '../src/features/holding/calculate.ts';
import { calculate } from '../src/features/holdings/calculate.ts';
import { calculate as tax } from '../src/features/tax/calculate.ts';
import type { Data } from '../src/features/types.ts';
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

test('the page of a holding ignores the lots of its broker, or invents a sale', async (t) => {
  const buy = { account: 'ZQ1', key: 'ZQT1', date: '2030-01-02', symbol: 'ZQA', currency: 'USD', price: 40 } as const;
  const bought = (quantity: number) => [{ ...buy, kind: 'buy', quantity } as const];
  const lot = { symbol: 'ZQA', currency: 'USD', acquired: '2028-01-03' };
  const sale = { ...buy, key: 'ZQT2', kind: 'sell', quantity: 2 } as const;
  const broker = account('ZQ1', 'ZQ One', [row('ZQA', 2)], [...bought(2), sale]);
  const own = account('ZQ2', 'ZQ Two', [row('ZQA', 3)], bought(4));
  assert.ok(broker.statement);
  const tomorrow = { ...lot, acquired: '2031-01-02', quantity: 1, cost: 30 };
  broker.statement.openLots = { complete: true, rows: [{ ...lot, quantity: 2, cost: 30 }, tomorrow] };
  broker.statement.closedLots = [
    { ...lot, key: 'ZQL1', closed: '2030-01-02', quantity: 1, cost: 15, proceeds: 40 },
    { ...lot, key: 'ZQL2', closed: '2030-01-02', quantity: 1, cost: 15, proceeds: null },
    // Of a later day, as the open one above and the sale below.
    { ...lot, key: 'ZQL3', closed: '2031-01-02', quantity: 1, cost: 15, proceeds: 40 },
  ];
  const folder = market(t);
  async function page(...stored: StoredAccount[]) {
    const result = holding(await source(stored, { market: folder, now }), { symbol: 'ZQA' });
    return { open: result?.open, sold: result?.sold, incomplete: result?.incomplete };
  }
  const open = { account: 'ZQ One', acquired: '2028-01-03', quantity: 2, cost: 30, gain: 70, term: 'long' };
  const sold = [
    { account: 'ZQ One', cost: 15, gain: 25 },
    { account: 'ZQ One', cost: 15, proceeds: null, gain: null },
  ];
  same(await page(broker), { open: [open], sold, incomplete: false });
  // One of the four shares is gone and no sale is known.
  const rest = { account: 'ZQ Two', acquired: '2030-01-02', quantity: 3, cost: 120, gain: 30, term: 'short' };
  same(await page(own), { open: [rest], sold: [], incomplete: true });
  same(await page(broker, own), { open: [open, rest], sold, incomplete: true });
  const gone = account('ZQ3', 'ZQ Three', [], [...bought(4), { ...sale, quantity: 5 }]);
  same(await page(gone), { open: [], sold: [], incomplete: true });
  // A sale of a later day hasn't happened yet: the lot is still open.
  const later = { ...sale, date: '2031-01-02', quantity: 3 };
  const early = account('ZQ2', 'ZQ Two', [row('ZQA', 3)], [...bought(3), later]);
  same(await page(early), { open: [rest], sold: [], incomplete: false });
  // The broker's lots of another listing are not worth this one's price.
  broker.statement.openLots.rows = [{ ...lot, currency: 'SEK', quantity: 2, cost: 30 }];
  same(await page(broker), { open: [{ value: null, gain: null }] });
  const foreign = account('ZQ2', 'ZQ Two', [row('ZQA', 2)], [{ ...buy, kind: 'buy', quantity: 2, currency: 'SEK' }]);
  same(await page(foreign), { open: [{ value: null, gain: null }] });
  // Lots without a list of the shares have no price, but they are there.
  broker.statement.openLots.rows = [{ ...lot, quantity: 2, cost: 30 }];
  broker.statement.holdings = { complete: false, rows: [] };
  same(await page(broker), { open: [{ ...open, value: null, gain: null }], sold, incomplete: true });
  broker.statement.closedLots = [];
  same(await page(broker), { open: [{ account: 'ZQ One', cost: 30 }], sold: [] });
});

test('the tax page takes the lots of the transactions where the broker lists others, or the price of another listing', async (t) => {
  const buy = { account: 'ZQ1', key: 'ZQT1', date: '2029-01-03', symbol: 'ZQA', currency: 'USD', price: 40 } as const;
  const trades = [
    { ...buy, kind: 'buy', quantity: 3 } as const,
    { ...buy, key: 'ZQT2', kind: 'sell', date: '2030-01-02', quantity: 1 } as const,
  ];
  const broker = account('ZQ1', 'ZQ One', [row('ZQA', 2)], trades);
  const own = account('ZQ2', 'ZQ Two', [row('ZQA', 2)], trades);
  assert.ok(broker.statement);
  const lot = { symbol: 'ZQA', currency: 'USD', acquired: '2028-01-03' };
  const listed = { ...lot, quantity: 2, cost: 30 };
  broker.statement.openLots = { complete: true, rows: [listed] };
  const sold = { ...lot, key: 'ZQL1', closed: '2030-01-02', quantity: 1, cost: 15, proceeds: 40 };
  broker.statement.closedLots = [sold];
  for (const one of [broker, own]) Object.assign(one.account, { taxType: 'taxable' });
  const folder = market(t);
  const page = async (...stored: StoredAccount[]) => tax(await source(stored, { market: folder, now }));
  // 2 shares at 50 less the broker's 30, and 40 less 15. By the transactions 2 x 50 - 2 x 40, and 40 - 40.
  same(await page(broker), { open: { longTerm: 70, total: 70 }, years: [{ year: 2030, longTerm: 25 }], leftOut: 0 });
  same(await page(own), { open: { shortTerm: 20, longTerm: 0 }, years: [{ year: 2030, shortTerm: 0 }], leftOut: 0 });
  same(await page(broker, own), {
    open: { shortTerm: 20, longTerm: 70 },
    years: [{ year: 2030, longTerm: 25, shortTerm: 0 }],
  });
  // The broker doesn't say what the sale brought: it is left out and not a gain.
  broker.statement.closedLots = [{ ...sold, proceeds: null }];
  same(await page(broker), { years: [], leftOut: 1, sold: [{ unknown: 1, rows: [{ proceeds: null, gain: null }] }] });
  // A sale that the broker lists without its lot is named, and in no year.
  broker.statement.closedLots = [];
  same(await page(broker), { years: [], leftOut: 1, incomplete: [{ account: 'ZQ One', symbol: 'ZQA' }] });
  broker.statement.openLots.rows = [{ ...listed, currency: 'SEK' }];
  same(await page(broker), { open: { known: false, withoutPrice: 1, lots: [{ value: null, gain: null }] } });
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
    await assert.rejects(source([stored, wrong], { market: folder }), /incomplete or newer than the last close/);
  }
});
