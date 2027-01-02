import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { type TradingPrice, trading } from '../src/core/trading.ts';
import { history } from '../src/data/market.ts';
import { calculate } from '../src/features/holdings/calculate.ts';
import { answers, same } from './same.ts';

type Case = { case: string; input: Parameters<typeof trading>[0]; expected: unknown };
const { cases } = answers('trading') as { cases: Case[] };
assert.ok(cases.length > 0);
for (const one of cases) {
  test(one.case, () => {
    const copy = structuredClone(one.input);
    same(trading(one.input), one.expected);
    assert.deepEqual(one.input, copy);
  });
}

function days(length: number): TradingPrice[] {
  return Array.from({ length }, (_, i) => ({
    day: new Date(Date.UTC(2028, 0, i + 1)).toISOString().slice(0, 10),
    close: 20 + (i % 7),
    volume: 0,
  }));
}

test('a missing close or common return keeps the indicator unknown until its exact minimum', () => {
  const index = days(200);
  const result = (count: number) => trading({ history: index.slice(0, count), index });
  assert.ok(Object.values(result(0)).every((value) => value === null));
  for (const [key, minimum] of [
    ['rsi', 15],
    ['macd', 35],
    ['against50', 50],
    ['against200', 200],
    ['momentum20', 21],
    ['beta', 127],
  ] as const) {
    assert.equal(result(minimum - 1)[key], null, key);
    assert.ok(Number.isFinite(result(minimum)[key]), key);
  }
  same(result(127), { beta: 1, volume: 0, volumeAgainst20: null });
  const flat = days(366).map((row) => ({ ...row, close: 5 }));
  same(trading({ history: flat, index: flat }), { inRange: null, rsi: null, beta: null, macd: 0, momentum20: 0 });
});

test('invalid volume and inverted daily prices cannot produce trading figures', () => {
  const rows = days(365);
  const last = { day: '2028-12-31', close: 20, volume: -1 };
  same(trading({ history: [...rows, last], index: [] }), { volume: null, volumeAgainst20: null });
  same(trading({ history: [...rows, { ...last, low: 21 }], index: [] }), {
    rangeLow: null,
    rangeHigh: null,
    inRange: null,
    dividendYield: 0,
  });
});

test('constant index returns have no variance even when their rounded mean differs', () => {
  const rows = days(127);
  const index = rows.map(({ day }) => ({ day, close: 10, dividend: 1 }));
  assert.equal(trading({ history: rows, index }).beta, null);
});

test('beta counts only common return dates and includes the dividend on each side', () => {
  const rows = days(128).map((row, i) => ({ ...row, close: 5, dividend: i === 30 ? 1 : 0 }));
  const index = rows.slice(1);
  same(trading({ history: rows, index }), { beta: 1 });
  same(trading({ history: rows.filter((_, i) => i !== 60), index }), { beta: null });
});

test('a split and spin-off adjust earlier volumes and dividends but leave the last day in new shares', () => {
  const rows = days(20).map((row) => ({ ...row, close: 30, volume: 5 }));
  const last = { day: '2029-01-01', close: 10, split: 2, spin_off: 1.5, dividend: 1, volume: 15 };
  const input = { history: [...rows, last], index: [] };
  same(trading(input), { returnToday: 0.1, returnYear: 0.1, volumeAgainst20: 0, momentum20: 0 });
  same(trading({ ...input, history: [...rows.slice(1), { day: '2028-12-31', close: 30 }, last] }), {
    volumeAgainst20: null,
  });
});

test('the month begins with an older close, misses a dividend, or has a figure without a close in the month before', () => {
  const month = (...history: TradingPrice[]) => trading({ history, index: [] }).returnMonth;
  const before = { day: '2028-04-28', close: 50 };
  const first = { day: '2028-05-02', close: 40 };
  const last = { day: '2028-05-03', close: 60 };
  const close = (ours: number | null, expected: number) => assert.ok(Math.abs((ours ?? NaN) - expected) < 1e-12);
  close(month({ day: '2028-04-27', close: 30 }, before, first, last), 0.2);
  close(month(before, { ...first, dividend: 1 }, last), 0.23);
  close(month(before, first), -0.2);
  close(month({ day: '2028-12-29', close: 50 }, { day: '2029-01-02', close: 60 }), 0.2);
  assert.equal(month(first, last), null);
  assert.equal(month({ day: '2028-03-31', close: 50 }, first, last), null);
  assert.equal(month(before, { ...first, dividend: NaN }, last), null);
});

test('one close of zero in a long history breaks every page that lists the holding', () => {
  const rows = days(500);
  const full = trading({ history: rows, index: rows });
  const without = (at: number, close = 0) =>
    trading({ history: rows.map((row, i) => (i === at ? { ...row, close } : row)), index: rows });
  // A gap before all that a figure looks at changes nothing. Two follow the whole history, and so move by almost nothing.
  const { rsi, macd, ...others } = without(5);
  const { rsi: fullRsi, macd: fullMacd, ...fullOthers } = full;
  assert.deepEqual(others, fullOthers);
  assert.ok(Math.abs(Number(rsi) - Number(fullRsi)) < 1e-6 && Math.abs(Number(macd) - Number(fullMacd)) < 1e-6);
  for (const bad of [0, -1]) {
    const recent = { returnTwelveMonths: null, rangeLow: null, inRange: null, against50: null, beta: null };
    same(without(490, bad), { ...recent, rsi: null, macd: null, dividendYield: 0 });
    // They are back once enough days follow the gap, and never take the two days around it for one.
    for (const [key, minimum] of [
      ['rsi', 15],
      ['macd', 35],
    ] as const) {
      const after = trading({ history: rows.slice(-minimum), index: rows })[key];
      assert.ok(Number.isFinite(after), key);
      assert.equal(without(499 - minimum, bad)[key], after);
      assert.equal(without(500 - minimum, bad)[key], null);
    }
    const { volume, volumeAgainst20, ...last } = without(499, bad);
    assert.ok(Object.values(last).every((value) => value === null));
  }
});

test('a replaced collector file updates cached highs, lows and volume, including empty fields', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'trading-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'portfolio'));
  const path = join(folder, 'portfolio', 'ZQA.parquet');
  function write(volume: number) {
    const bytes = parquetWriteBuffer({
      columnData: [
        { name: 'day', data: ['2029-01-01', '2029-01-02'] },
        { name: 'source', data: ['sample', 'sample'] },
        { name: 'close', data: [5, 6] },
        ...Object.entries({ split: 1, spin_off: 1, dividend: 0, high: 7, low: 4, volume }).map(([name, value]) => ({
          name,
          data: [null, value],
          type: 'DOUBLE' as const,
        })),
      ],
      kvMetadata: [{ key: 'collector', value: JSON.stringify({ currency: 'USD' }) }],
    });
    writeFileSync(path, new Uint8Array(bytes));
  }
  write(5);
  const read = () => history(folder, 'ZQA');
  const [first, second] = await Promise.all([read(), read()]);
  assert.equal(first, second);
  same(first?.rows, [
    { high: null, low: null, volume: null },
    { high: 7, low: 4, volume: 5 },
  ]);
  write(6);
  assert.equal((await read())?.rows.at(-1)?.volume, 6);
});

test('100 holdings with ten years of history take under a second and use the close during live trading', () => {
  const holdings = Array.from({ length: 100 }, (_, i) => ({
    account: 'ZQ1',
    symbol: `ZQ${i}`,
    currency: 'USD',
    quantity: 1,
  }));
  const indexHistory = days(3653).filter(({ day }) => ![0, 6].includes(new Date(day).getUTCDay()));
  const histories = Object.fromEntries(holdings.map(({ symbol }) => [symbol, indexHistory.map((row) => ({ ...row }))]));
  const day = '2038-01-04';
  const now = `${day}T11:00:00-05:00`;
  const quote = { day, at: now, last: 90, previous: 25 };
  const market = { now, closes: {}, rates: {}, histories, indexHistory, indexQuote: quote, quotes: { ZQ0: quote } };
  const start = performance.now();
  const result = calculate({ holdings, market, history: { accounts: {} } });
  const elapsed = performance.now() - start;
  assert.equal(result.status.state, 'open');
  const rows = result.sections[0]?.rows;
  assert.equal(rows?.filter((row) => row.trading?.beta === 1).length, 100);
  same(rows?.[0], {
    price: 90,
    closeDay: indexHistory.at(-1)?.day,
    trading: trading({ history: indexHistory, index: indexHistory }),
  });
  assert.ok(elapsed < 1000, `${elapsed} ms`);
});
