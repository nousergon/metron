import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { choose } from '../src/core/choice.ts';
import { sample } from '../src/data/sample.ts';
import { calculate as holdings } from '../src/features/holdings/calculate.ts';
import { features } from '../src/features/list.ts';
import { calculate } from '../src/features/performance/calculate.ts';
import type { PerformanceProps } from '../src/features/performance/feature.ts';
import { same } from './same.ts';

test('performance and holdings disagree on the dates or last digit of a return', () => {
  assert.equal(features[1]?.name, 'performance');
  const actual = (['month', 'year', 'twelveMonths'] as const).map((span) => calculate(sample, span).result?.afterCosts);
  assert.deepEqual(
    actual,
    holdings(sample).returns.map(({ value }) => value),
  );
});

function complete() {
  const data = structuredClone(sample);
  // Start after the transfer missing from the sample statement.
  for (const [account, rows] of Object.entries(data.history.accounts)) {
    data.history.accounts[account] = rows.filter((one) => one.day >= '2028-01-05');
  }
  return data;
}

test('a year loses money at the boundary or counts outside money as gain', () => {
  const { years } = calculate(complete());
  assert.equal(years.length, 2);
  for (const [i, { start, outsideMoney, gain, end }] of years.entries()) {
    assert.ok(start !== null && gain !== null && end !== null);
    same(start + outsideMoney + gain, end);
    if (i) assert.equal(end, years[i - 1]?.start);
  }
});

test('Everything includes an unexplained transfer or loses the day that explains its start', () => {
  const { result, years, reason, index, risk } = calculate(sample, 'everything');
  assert.equal(result?.from, '2028-01-05');
  assert.equal(reason, '2028-01-05 shares do not add up');
  assert.equal(years[1]?.reason, reason);
  assert.equal(years[1]?.afterCosts, null);
  assert.equal(years[1]?.index, null);
  const clean = calculate(complete(), 'everything');
  assert.ok(index !== null && risk?.volatility != null);
  assert.equal(index, clean.index);
  assert.equal(risk.volatility, clean.risk?.volatility);
});

test('the growth of 100 ends elsewhere than the return, starts elsewhere than 100 or lacks a line', () => {
  for (const span of ['month', 'year', 'twelveMonths', 'everything'] as const) {
    const { growth, result, index } = calculate(sample, span);
    assert.deepEqual(
      growth.map((one) => one.name),
      ['All chosen accounts', 'SPY, with dividends', 'ZQ1', 'ZQ2'],
    );
    for (const { points } of growth) {
      assert.deepEqual(points[0], { day: result?.from, value: 100 });
      assert.equal(points.at(-1)?.day, result?.to);
    }
    const [choice, spy] = growth.map(({ points }) => (points.at(-1)?.value ?? Number.NaN) / 100 - 1);
    assert.ok(Math.abs((choice ?? Number.NaN) - (result?.afterCosts ?? Number.NaN)) < 1e-12);
    assert.ok(Math.abs((spy ?? Number.NaN) - (index ?? Number.NaN)) < 1e-12);
  }
});

test('an account line counts the transactions of another account or a single account is drawn twice', () => {
  const { ZQ1, ZQ2 } = sample.history.accounts;
  assert.ok(ZQ1 && ZQ2);
  const own = (name: string) => sample.history.transactions.filter((one) => one.account === name);
  const alone = (name: string, rows: typeof ZQ1) => ({
    ...sample,
    holdings: sample.holdings.filter((one) => one.account === name),
    history: { ...sample.history, accounts: { [name]: rows }, transactions: own(name) },
  });
  const both = calculate(sample).growth;
  for (const [i, one] of [alone('ZQ1', ZQ1), alone('ZQ2', ZQ2)].entries()) {
    const { growth } = calculate(one);
    assert.equal(growth.length, 2);
    assert.deepEqual(growth[0], both[i + 2]);
  }
  const accounts = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((name) => [name, ZQ1]));
  const many = { ...sample, holdings: [], history: { ...sample.history, accounts } };
  assert.equal(calculate(many).growth.length, 2);
});

test('an evening that does not add up is drawn flat, or nothing is drawn after it', () => {
  const data = structuredClone(sample);
  const day = '2029-12-20';
  const at = data.history.accounts.ZQ1?.findIndex((one) => one.day === day) ?? -1;
  // The money arrives and no transaction says so. It stays, so that only this evening is unknown.
  for (const one of data.history.accounts.ZQ1?.slice(at) ?? []) one.cash += 50;
  const { growth, result } = calculate(data, 'month');
  assert.equal(result?.afterCosts, null);
  const points = growth[0]?.points ?? [];
  const gap = points.findIndex((one) => one.day === day);
  assert.deepEqual(
    points.filter(({ value }) => value === null),
    [{ day, value: null }],
  );
  const before = points[gap - 1]?.value;
  const after = points[gap + 1]?.value;
  const evenings = Object.values(data.history.accounts).map((rows) => rows.slice(at, at + 2));
  const total = (i: number) => evenings.reduce((sum, rows) => sum + (rows[i]?.holdings ?? 0) + (rows[i]?.cash ?? 0), 0);
  assert.ok(before && after);
  same(after / before, total(1) / total(0));
  assert.ok(growth[3]?.points.every(({ value }) => value !== null));
});

test('the space between the value and the money paid in is not the gain, or a rolling figure is that of another day', () => {
  for (const span of ['month', 'year', 'twelveMonths', 'everything'] as const) {
    const { money, rolling, result, risk } = calculate(sample, span);
    const [value, paid] = money.map(({ points }) => points.at(-1)?.value ?? Number.NaN);
    assert.ok(result?.gain != null && Math.abs((value ?? 0) - (paid ?? 0) - result.gain) < 0.005);
    assert.equal(money[1]?.points[0]?.value, result.start);
    const last = risk?.rollingLast;
    assert.ok(last);
    assert.deepEqual(rolling.volatility.at(-1), { day: result.to, value: last.volatility });
    assert.deepEqual(rolling.sharpe.at(-1), { day: result.to, value: last.sharpe });
    assert.equal(rolling.moreDays, 0);
  }
});

test('money that nobody recorded counts as gain in the chart, or unknown cash as an empty account', () => {
  const day = '2029-12-20';
  function edited(change: (one: { day: string; cash: number | null }) => void) {
    const data = structuredClone(sample);
    for (const one of data.history.accounts.ZQ1 ?? []) change(one);
    const { money, rolling } = calculate(data, 'month');
    const unknown = money.map(({ points }) => points.filter(({ value }) => value === null).map((one) => one.day));
    return { unknown, rolling };
  }
  const late = edited((one) => {
    if (one.day >= day && one.cash !== null) one.cash += 50;
  });
  assert.deepEqual(late.unknown[0], []);
  assert.equal(late.unknown[1]?.length, 12);
  assert.equal(late.unknown[1]?.[0], day);
  assert.deepEqual(late.rolling, { volatility: [], sharpe: [], moreDays: null });
  const cash = edited((one) => {
    if (one.day === day) one.cash = null;
  });
  assert.deepEqual(cash.unknown[0], [day]);
  assert.equal(cash.unknown[1]?.[0], day);
});

test('money paid in between two evenings is drawn on the day of the next one', () => {
  const data = structuredClone(sample);
  const days = ['2029-10-15', '2029-12-10', '2029-12-31'];
  for (const [account, rows] of Object.entries(data.history.accounts)) {
    data.history.accounts[account] = rows.filter(({ day }) => days.includes(day));
  }
  const withdrawal = { kind: 'withdrawal', date: '2029-12-01', account: 'ZQ1', currency: 'USD', amount: 50 } as const;
  const at = data.history.transactions.findLastIndex((one) => one.date <= withdrawal.date);
  data.history.transactions.splice(at + 1, 0, withdrawal);
  for (const one of data.history.accounts.ZQ1 ?? []) if (one.day > withdrawal.date) one.cash -= withdrawal.amount;
  const { money, result } = calculate(data);
  const start = result?.start ?? Number.NaN;
  // Each of the two accounts gets 500 on the first of a month.
  same(money[1]?.points, [
    { day: '2029-10-15', value: start },
    { day: '2029-11-01', value: start + 1000 },
    { day: '2029-12-01', value: start + 1950 },
    { day: '2029-12-10', value: start + 1950 },
    { day: '2029-12-31', value: start + 1950 },
  ]);
});

test('the evenings do not explain the return, or the oldest ones are shown in place of the newest', () => {
  const { evenings, eveningCount, result } = calculate(sample, 'month');
  assert.equal(evenings.length, eveningCount);
  assert.equal(evenings[0]?.day, result?.to);
  assert.deepEqual(evenings.at(-1), { day: result?.from, value: result?.start, change: undefined });
  const returns = evenings.flatMap(({ change }) => (change ? [change.return ?? Number.NaN] : []));
  same(returns.reduce((product, one) => product * (1 + one), 1) - 1, result?.afterCosts);
  const year = calculate(sample, 'year');
  assert.equal(year.evenings.length, 60);
  assert.equal(year.eveningCount, 366);
  assert.equal(year.evenings[0]?.day, year.result?.to);
});

test('every evening that does not add up has the reason of the first one', () => {
  const data = structuredClone(sample);
  for (const one of data.history.accounts.ZQ1 ?? []) {
    if (one.day >= '2029-12-10') one.cash += 50;
    if (one.day >= '2029-12-20') one.shares.ZQA = 1;
  }
  const reasons = calculate(data, 'month').evenings.flatMap(({ change }) => change?.reason ?? []);
  assert.deepEqual(reasons, ['2029-12-20 shares do not add up', '2029-12-10 value does not add up']);
});

test('a short span does not say how many more days the rolling figures need', () => {
  function rolling(from: string, step = 1) {
    const data = structuredClone(sample);
    for (const [account, rows] of Object.entries(data.history.accounts)) {
      data.history.accounts[account] = rows.filter((one) => one.day >= from).filter((_, i) => i % step === 0);
    }
    return calculate(data).rolling;
  }
  // 29 returns in 29 days, then 30 in 30.
  assert.deepEqual(rolling('2029-12-02'), { volatility: [], sharpe: [], moreDays: 1 });
  assert.equal(rolling('2029-12-01').volatility.length, 1);
  // 15 returns in 30 days.
  assert.equal(rolling('2029-12-01', 2).moreDays, 5);
});

function shortSpan() {
  const data = structuredClone(sample);
  for (const [account, rows] of Object.entries(data.history.accounts)) {
    data.history.accounts[account] = rows.slice(-2);
  }
  data.market.indexHistory = [
    { day: '2029-12-28', close: 50 },
    { day: '2029-12-31', close: 54, dividend: 1 },
    { day: '2030-01-02', close: 80 },
  ];
  return data;
}

test('SPY drops dividends, extends past the account or silently skips a missing close', () => {
  const data = shortSpan();
  const { index, difference, years, result, risk } = calculate(data);
  assert.ok(result?.afterCosts != null);
  same(index, 0.1);
  same(years[0]?.index, 0.1);
  same(difference, result.afterCosts - 0.1);
  assert.equal(risk, null);
  const close = data.market.indexHistory?.[1];
  assert.ok(close);
  close.split = 0;
  const broken = calculate(data);
  assert.equal(broken.index, null);
  assert.equal(broken.result?.afterCosts, result.afterCosts);
  data.market.indexHistory = data.market.indexHistory?.filter((row) => row !== close) ?? [];
  assert.equal(calculate(data).difference, null);
  assert.deepEqual(calculate(data).growth[1]?.points, []);
});

test('SPY counts a dividend twice or reports a flat return without a trading calendar', () => {
  const data = shortSpan();
  const rows = data.market.indexHistory;
  const close = rows?.[1];
  assert.ok(rows && close);
  data.market.indexHistory = [...rows, close];
  assert.equal(calculate(data).index, null);
  data.market.indexHistory = rows.slice(0, 1);
  data.freshness.tradingDays = [];
  assert.equal(calculate(data).difference, null);
});

test('a truncated calendar and price history leave a stale SPY return standing', () => {
  const data = shortSpan();
  const lastClose = '2029-12-28';
  data.freshness.tradingDays = data.freshness.tradingDays.filter((day) => day <= lastClose);
  data.market.indexHistory = data.market.indexHistory?.filter(({ day }) => day <= lastClose) ?? [];
  const { result, index, difference, years } = calculate(data);
  assert.ok(result?.afterCosts != null);
  assert.equal(index, null);
  assert.equal(difference, null);
  assert.equal(years[0]?.index, null);
  data.freshness.tradingDays.push('2029-12-32');
  assert.equal(calculate(data).index, null);
});

test('SPY counts an off-calendar price instead of using the preceding close for a weekend', () => {
  const data = shortSpan();
  const weekend = '2029-12-29';
  for (const [account, rows] of Object.entries(sample.history.accounts)) {
    data.history.accounts[account] = rows.filter(({ day }) => day >= '2029-12-28' && day <= weekend);
  }
  assert.equal(calculate(data).index, 0);
  data.market.indexHistory = [...(data.market.indexHistory ?? []), { day: weekend, close: 60 }];
  const { index, difference, years } = calculate(data);
  assert.equal(index, null);
  assert.equal(difference, null);
  assert.equal(years[0]?.index, null);
});

test('sparse evenings hide risk figures even when the span is long enough', () => {
  const data = structuredClone(sample);
  const days = ['2029-12-01', '2029-12-21', '2029-12-31'];
  for (const [account, rows] of Object.entries(data.history.accounts)) {
    data.history.accounts[account] = rows.filter(({ day }) => days.includes(day));
  }
  assert.ok((calculate(data).risk?.volatility ?? 0) > 0);
  for (const rows of Object.values(data.history.accounts)) rows.pop();
  const { risk } = calculate(data);
  assert.ok(risk?.worstFall != null);
  assert.equal(risk.volatility, null);
});

test('a holding without history resolves to an inherited property instead of an unavailable return', () => {
  const data = shortSpan();
  data.holdings = data.holdings.map((row) => ({ ...row, account: 'constructor' }));
  const { result, years } = calculate(data);
  assert.equal(result, null);
  assert.deepEqual(years, []);
});

function render(data: Omit<PerformanceProps, 'query'>) {
  const bundle = buildSync({
    entryPoints: ['src/features/performance/page.tsx'],
    bundle: true,
    packages: 'external',
    platform: 'node',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    write: false,
  }).outputFiles[0]?.text;
  assert.ok(bundle);
  const module = { exports: {} };
  new Function('module', 'require', bundle)(module, createRequire(import.meta.url));
  const { default: Page } = module.exports as typeof import('../src/features/performance/page.tsx');
  return renderToStaticMarkup(createElement(Page, { ...data, query: {} }));
}

test('a cash mismatch presents holdings as the account or compares them to SPY', () => {
  const data = shortSpan();
  const last = data.history.accounts.ZQ1?.at(-1);
  assert.ok(last);
  last.cash += 1;
  const { result, difference } = calculate(data);
  assert.equal(result?.afterCosts, null);
  assert.ok(result?.holdingsAlone != null);
  assert.equal(difference, null);

  const html = render(data);
  assert.match(html, /A gap is an evening whose return is unknown/);
  assert.match(html, /<th scope="row"><time>2029-12-31/);
  assert.match(html, /over time are not known\. 2029-12-31 value does not add up/);
  assert.match(html, /Return of the holdings alone/);
  assert.match(html, /<summary title="2029-12-31 value does not add up"/);
});

test('an evening with unknown cash stops the page or leaves no reason for the missing return', () => {
  const ZQ1 = sample.portfolio.accounts.ZQ1?.map((one) => (one.day === '2029-12-28' ? { ...one, cash: null } : one));
  assert.ok(ZQ1);
  const { history, holdings } = choose({ ...sample.portfolio, accounts: { ...sample.portfolio.accounts, ZQ1 } }, [
    'ZQ1',
  ]);
  assert.match(render({ ...sample, history, holdings }), /<summary title="2029-12-28 cash unknown"/);
});

test('the names do not add up to the difference to the index, or a foreign one is not in dollars', () => {
  const data = structuredClone(sample);
  const day = data.portfolio.members.day;
  data.history.ratesByDay.SEK[day] = 0.11;
  const { names, others, difference, withoutReturn } = calculate(data).why;
  assert.ok(names && others !== undefined && difference !== undefined);
  const [before, after] = ['2029-12-28', day].map((one) =>
    Object.values(data.history.accounts)
      .map((rows) => rows.find((evening) => evening.day === one))
      .reduce((sum, one) => sum + (one?.holdings ?? Number.NaN) + (one?.cash ?? Number.NaN), 0),
  );
  const index = data.market.indexHistory?.slice(-2).map((one) => one.close) ?? [];
  const expected = (after ?? 0) / (before ?? 0) - (index[1] ?? 0) / (index[0] ?? 0);
  assert.ok(Math.abs(difference - expected) < 1e-12);
  assert.ok(Math.abs(names.reduce((sum, one) => sum + one.difference, others) - expected) < 1e-12);
  assert.ok(names.length);
  const closes = data.market.histories?.ZQC?.slice(-2).map((one) => one.close) ?? [];
  const foreign = names.find((one) => one.symbol === 'ZQC');
  same(
    [foreign?.ourWeight, foreign?.return],
    [((closes[0] ?? 0) * 0.1) / (before ?? 0), ((closes[1] ?? 0) * 0.11) / ((closes[0] ?? 0) * 0.1) - 1],
  );
  // The fund has only its broker's price.
  assert.equal(withoutReturn, 1);
  Object.assign(data.market.currencies ?? {}, { ZQC: 'USD' });
  assert.equal(calculate(data).why.withoutReturn, 2, 'prices of another listing make a return');
  // ZQ2 holds the listing in dollars that the prices are of, and ZQ1 the one in kronor.
  const held = data.holdings.find((one) => one.symbol === 'ZQC');
  assert.ok(held);
  for (const one of data.history.accounts.ZQ2?.filter((one) => one.day >= '2029-12-28') ?? []) {
    one.shares.ZQC = 2;
    one.holdings += 2 * ((one.day === day ? closes[1] : closes[0]) ?? 0);
  }
  const dollars = { ...held, account: 'ZQ2', currency: 'USD', quantity: 2 };
  for (const holdings of [
    [...data.holdings, dollars],
    [dollars, ...data.holdings],
  ]) {
    const { names, withoutReturn } = calculate({ ...data, holdings }).why;
    same(
      names?.find((one) => one.symbol === 'ZQC'),
      {
        ourWeight: (2 * (closes[0] ?? 0)) / ((before ?? 0) + 2 * (closes[0] ?? 0)),
        return: (closes[1] ?? 0) / (closes[0] ?? 0) - 1,
      },
    );
    assert.equal(withoutReturn, 2);
  }
});

test('the names of another day explain the difference, or names that do not explain it are shown', () => {
  const written = (data: typeof sample) => {
    const html = render(data);
    return html.slice(html.indexOf('<h2>Why'), html.indexOf('<h2>Calendar')).replace(/<[^>]+>/g, ' ');
  };
  assert.match(
    written(sample),
    /On 2029-12-31 the portfolio did 0\.47 points more than .*All others .*without a return.*: 1\./,
  );
  const data = structuredClone(sample);
  const { members } = data.portfolio;
  for (const row of members.rows) row.return += 0.01;
  assert.match(written(data), /0\.47 points more than .*do not explain/);
  assert.doesNotMatch(written(data), /All others/);
  members.day = '2029-12-28';
  const old = written(data);
  assert.match(old, /members is of 2029-12-28\. The last closed day is 2029-12-31\./);
  assert.doesNotMatch(old, /the portfolio did/);
  members.rows = [];
  assert.match(written(data), /There is no list/);
});
