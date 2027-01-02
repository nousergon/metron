import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server';
import type { Observation } from '../src/core/account-return.ts';
import { sample, sampleAt } from '../src/data/sample.ts';
import { calculate, type Row } from '../src/features/holdings/calculate.ts';
import * as list from '../src/features/list.ts';
import { calculate as performance } from '../src/features/performance/calculate.ts';
import { column } from '../src/parts/figures.ts';
import { type Query, readTableAddress, writeTableAddress } from '../src/parts/table-address.ts';
import { chosen } from '../src/web/view.ts';
import { same } from './same.ts';

// Next loads JSX and CSS in production; bundle the page for Node as in scale.test.ts.
const bundle = buildSync({
  stdin: {
    contents: `export { default as Page } from './app/[feature]/page.tsx';
export { default as Holding } from './src/features/holding/page.tsx';
export { default as Holdings, refreshPauseMs } from './src/features/holdings/page.tsx';
export { Table } from './src/parts/table.tsx';
export { groups } from './src/features/holdings/groups/list.ts';`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  packages: 'external',
  external: ['*/features/list.ts'],
  platform: 'node',
  jsx: 'automatic',
  loader: { '.css': 'empty' },
  write: false,
}).outputFiles[0]?.text;
assert.ok(bundle);
const module = { exports: {} };
const load = createRequire(import.meta.url);
const cookies = new Map<string, { value: string }>();
// Static rendering runs no effects and has no Next router.
new Function('module', 'require', bundle)(module, (name: string) => {
  if (name.endsWith('/features/list.ts')) return list;
  if (name === 'next/headers') return { cookies: async () => cookies };
  return name === 'next/navigation' ? { useRouter: () => ({}) } : load(name);
});
const { Page, Holding, Holdings, refreshPauseMs, Table, groups } = module.exports as {
  Page: typeof import('../app/[feature]/page.tsx').default;
  groups: typeof import('../src/features/holdings/groups/list.ts').groups;
  refreshPauseMs: typeof import('../src/features/holdings/page.tsx').refreshPauseMs;
  Holding: typeof import('../src/features/holding/page.tsx').default;
  Holdings: typeof import('../src/features/holdings/page.tsx').default;
  Table: typeof import('../src/parts/table.tsx').Table;
};

const market = { now: sample.market.now, rates: sample.market.rates };

function close(price: number) {
  return { close: price, day: '2029-12-31' };
}

function whole(data = sample, query: Query = {}) {
  return renderToStaticMarkup(createElement(Holdings, { ...data, query }));
}

/** What a reader sees of it. */
const words = (html: string) => Array.from(html.matchAll(/>([^<]+)/g), ([, one]) => one?.trim()).join(' ');

const returnsPart = /<section aria-label="Returns">.*?<\/section>/;

/** The page without the table of the returns, so that the first table is the one of the holdings. */
function render(data = sample, query: Query = {}) {
  return whole(data, query).replace(returnsPart, '');
}

function follow(href: string | undefined): Query {
  assert.ok(href);
  assert.ok(href.startsWith('?'));
  const params = new URLSearchParams(href.replaceAll('&amp;', '&'));
  return Object.fromEntries(
    [...new Set(params.keys())].map((name) => {
      const values = params.getAll(name);
      return [name, values.length === 1 ? values[0] : values];
    }),
  );
}

function firstTable(html: string) {
  return html.slice(0, html.indexOf('</table>'));
}

function columnLinks(html: string) {
  return [...firstTable(html).matchAll(/<th scope="col"([^>]*)><a href="([^"]+)">([^<]+)/g)].map(
    ([, attributes, href, title]) => ({
      title,
      href,
      attributes,
    }),
  );
}

function amount(value: unknown) {
  assert.ok(typeof value === 'number');
  return value;
}

test('two missed trading days mark the shares date without changing the account fold key', () => {
  const { freshness } = sample;
  const account = 'ZQ2';
  const mark = `${account} * (Stale shares as of <time>${freshness.sharesAsOf[account]}</time>)`;
  assert.ok(render().includes(mark));
  const folded = follow(writeTableAddress({}, { section: account }));
  assert.match(render(sample, folded), /Show holdings in ZQ2 \* \(Stale shares/);
  const recent = { ...freshness, tradingDays: freshness.tradingDays.slice(0, -1) };
  const fresh = render({ ...sample, freshness: recent }, folded);
  assert.doesNotMatch(fresh, /Stale shares/);
  assert.match(fresh, /Show holdings in ZQ2</);
});

const returnHistory = {
  accounts: {
    ZQ1: (
      [
        ['2028-12-31', 10],
        ['2029-01-02', 20],
        ['2029-01-03', 30],
        ['2029-11-30', 40],
        ['2029-12-31', 50],
      ] as const
    ).map(([day, holdings]): Observation<number> => ({ day, holdings, cash: 50, shares: { ZQA: 1 } })),
  },
  transactions: [],
  ratesByDay: sample.history.ratesByDay,
};

const returnData = {
  ...sample,
  holdings: sample.holdings.filter(({ account }) => account === 'ZQ1'),
  history: returnHistory,
};

test('the twelve-month window advances with the market date even when neither evenings nor prices advance', () => {
  const { returns, status } = calculate(returnData);
  same(
    returns.map(({ value }) => value),
    [100 / 90 - 1, 100 / 60 - 1, 100 / 70 - 1],
  );
  const later = { ...returnData, market: { ...sample.market, now: '2030-01-03T11:00:00-05:00' } };
  const result = calculate(later);
  assert.equal(result.status.day, status.day);
  same(result.returns[2]?.value, 100 / 80 - 1);
});

test('a deposit is no gain, and evenings that do not add up have no gain either', () => {
  const evening = (day: string, holdings: number, cash: number, ZQA = 1) => ({ day, holdings, cash, shares: { ZQA } });
  const gains = (...evenings: ReturnType<typeof evening>[]) =>
    calculate({
      ...returnData,
      history: {
        ...returnHistory,
        accounts: { ZQ1: evenings },
        transactions: [{ kind: 'deposit', account: 'ZQ1', date: '2029-01-03', amount: 10, currency: 'USD' }],
      },
    }).returns;
  const before = [evening('2028-12-31', 10, 50), evening('2029-11-30', 40, 60)];
  same(
    gains(...before, evening('2029-12-31', 50, 60)).map(({ gain }) => gain),
    [10, 40, 40],
  );
  for (const { gain, account } of gains(...before, evening('2029-12-31', 50, 60, 2))) {
    assert.deepEqual(gain, { value: null, reason: '2029-12-31 shares do not add up' });
    assert.deepEqual(account, gain);
  }
});

test('the summary preserves Total explanations and names the holdings-only fallback', () => {
  const top = whole().match(returnsPart)?.[0] ?? '';
  const { total, returns } = calculate(sample);
  assert.ok(total);
  same(amount(total.holdings) + amount(total.cash), total.value);
  assert.ok(returns.every(({ value }) => typeof value === 'number'));
  assert.match(top, /Day<.*?<td><details>.*?Omitted: ZQ2: ZQE\.<\/details>/);
  assert.match(whole(returnData), /December 2029 \(account return\)<.*?\+11\.1%/);

  const evenings = returnHistory.accounts.ZQ1;
  const last = evenings.at(-1);
  assert.ok(last);
  function summary(latest: Observation<number>) {
    const accounts = { ZQ1: [...evenings.slice(0, -1), latest] };
    return whole({ ...returnData, history: { ...returnHistory, accounts } }).match(returnsPart)?.[0] ?? '';
  }
  assert.match(summary({ ...last, cash: 51 }), /December 2029 \(holdings alone\).*?\+25\.0%/);
  assert.match(summary({ ...last, shares: { ZQA: 2 } }), /—.*?<time>2029-12-31<\/time> shares do not add up/);
});

test('a lead counts the dividend of its fund, and one missing close takes only the lead over that fund', () => {
  const tradingDays = [...returnHistory.accounts.ZQ1.map(({ day }) => day), '2030-01-02'];
  const closes = tradingDays.slice(0, -1).map((day) => ({ day, close: 10 }));
  const histories = {
    QQQ: closes,
    IWM: closes.slice(0, -1),
    SPY: closes.map((row, i) => (i === 4 ? { ...row, dividend: 1 } : row)),
  };
  const { now, rates } = sample.market;
  const data = {
    ...returnData,
    freshness: { ...sample.freshness, tradingDays },
    market: { now, rates, closes: {}, histories },
  };
  for (const { value, leads } of calculate(data).returns) {
    same(leads, {
      SPY: amount(value) - 0.1,
      QQQ: value,
      IWM: { value: null, reason: 'Russell 2000: no price for a day of this span.' },
    });
  }
  const html = whole(data, { without: ['QQQ', 'ZQX'] });
  assert.ok(html.includes('Lead over S&amp;P 500') && html.includes('Lead over Russell 2000'));
  assert.ok(!html.includes('Lead over Nasdaq 100'));
  const shown = html.match(/<a href="([^"]*)">Nasdaq 100</)?.[1];
  assert.deepEqual(follow(shown), { without: 'ZQX' });
});

test('a holding without a quote of today passes for live, or nobody can see which one and why', () => {
  const day = '2030-01-02';
  const quote = { day, last: 10, previous: 10 };
  const held = (symbol: string, more = {}) => ({
    account: 'ZQ1',
    symbol,
    cost: null,
    kind: 'Stock',
    name: undefined,
    currency: 'USD',
    quantity: 1,
    ...more,
  });
  const data = {
    ...sample,
    holdings: [
      held('ZQA', { quantity: 12 }),
      held('ZQA', { account: 'ZQ2', quantity: -4 }),
      held('ZQB'),
      held('ZQB', { account: 'ZQ2' }),
      held('ZQC'),
      held('ZQD'),
      held('ZQE', { brokerValue: 50, brokerDay: '2029-12-31' }),
      held('ZQE', { account: 'ZQ2', quantity: -1, brokerValue: -50, brokerDay: '2029-12-28' }),
      held('ZQF', { currency: 'ZQX' }),
      held('ZQG'),
    ],
    market: {
      ...sample.market,
      quotes: {
        ZQA: quote,
        ZQB: { ...quote, suspect: true },
        ZQC: { ...quote, day: '2029-12-31' },
        ZQE: quote,
        ZQF: quote,
      },
      histories: { ZQD: [{ day: '2029-12-31', close: 10 }] },
    },
  };
  // 120 and -40 of these and 10, 10, 10, 10, 50 and -50, each without its sign.
  assert.deepEqual(calculate(data).live, {
    share: 160 / 300,
    others: [
      { name: 'ZQB', reason: 'The quote is doubtful.' },
      { name: 'ZQC', reason: 'The quote is of 2029-12-31.' },
      { name: 'ZQD', reason: 'No quote, so the close of 2029-12-31.' },
      { name: 'ZQE', reason: 'The broker’s value of 2029-12-31. The broker’s value of 2029-12-28.' },
      { name: 'ZQF', reason: 'No exchange rate, so no value in dollars.' },
      { name: 'ZQG', reason: 'No price.' },
    ],
  });
  assert.match(whole(data), /<summary>Quotes of today for <span>53\.3%<\/span> of the value of the holdings\.</);
  assert.equal(calculate({ ...data, market: { ...data.market, now: '2030-01-02T17:00:00-05:00' } }).live, null);
});

test('the range of the change adds up the holdings as if they moved together, or ignores the age of the quotes', () => {
  const days = Array.from({ length: 61 }, (_, i) => new Date(Date.UTC(2029, 9, 1 + i)).toISOString().slice(0, 10));
  // It gains and loses a tenth in turn, or the other way round.
  const closes = (first: number) =>
    days.map((day, i) => ({ day, close: 10 * (1 + first) ** Math.ceil(i / 2) * (1 - first) ** Math.floor(i / 2) }));
  const histories = { ZQA: closes(0.1), ZQB: closes(-0.1), ZQC: closes(0.1).slice(1), ZQD: closes(0.1) };
  const at = '2030-01-02T10:58:00-05:00';
  const quote = { day: '2030-01-02', last: 10, previous: 10, at };
  const early = { ...quote, at: '2030-01-02T10:13:00-05:00' };
  const range = (symbols: string[], now = '11:13') =>
    calculate({
      holdings: symbols.map((symbol) => ({ account: 'ZQ1', symbol, currency: 'USD', quantity: 1 })),
      history: { accounts: {}, transactions: [] },
      market: {
        now: `2030-01-02T${now}:00-05:00`,
        indexQuote: quote,
        indexHistory: histories.ZQA,
        quotes: {
          ZQA: quote,
          ZQB: quote,
          ZQC: quote,
          ZQD: early,
          ZQE: { ...quote, at: null },
          ZQF: { ...quote, at: 'soon' },
        },
        histories,
        closes: {},
        rates: {},
      },
    }).moved;
  const one = {
    minutes: 15,
    dollars: 1.96 * Math.sqrt(60 / 59) * Math.sqrt(15 / 390),
    withoutTime: [],
    withoutPrices: [],
  };
  same(range(['ZQA']), one);
  same(range(['ZQA'], '11:58'), { ...one, minutes: 60, dollars: 2 * one.dollars });
  same(range(['ZQA', 'ZQB']), { ...one, dollars: 0 });
  same(range(['ZQA', 'ZQC']), { ...one, withoutPrices: ['ZQC'] });
  same(range(['ZQA', 'ZQD']), { ...one, minutes: 60, dollars: one.dollars * (1 + 2) });
  // The oldest quote is that of a holding that isn't counted.
  histories.ZQD = histories.ZQD.slice(1);
  same(range(['ZQA', 'ZQD']), { ...one, minutes: 60, withoutPrices: ['ZQD'] });
  same(range(['ZQA', 'ZQE', 'ZQF']), { ...one, withoutTime: ['ZQE', 'ZQF'] });
  same(range(['ZQC']), { minutes: 15, dollars: null, withoutPrices: ['ZQC'] });
  same(range(['ZQE']), { minutes: null, dollars: null, withoutTime: ['ZQE'] });
  assert.equal(range(['ZQA'], '17:00'), null);
  assert.match(whole(), /The quotes are up to 2 minutes old\..* can have moved by ±<span>\$[\d.]+<\/span>/);
});

test('the parts of a span do not add up to its gain, or a fund hides the closes that it was compared by', () => {
  for (const { period, gain, funds } of calculate(sample).returns) {
    assert.ok(period && period.start !== null && period.end !== null && period.outsideMoney !== 0);
    same(period.end - period.start - period.outsideMoney, gain);
    assert.ok(funds.QQQ && funds.QQQ.opening.day <= period.from && funds.QQQ.closing.day <= period.to);
  }
  // December ends on Saturday the 29th for this account, and the month's evening before is Friday's.
  const [friday, saturday] = ['2029-12-28', '2029-12-29'];
  const evening = (day: string) => ({ day, holdings: 50, cash: 50, shares: {} });
  const weekend = {
    ...returnData,
    history: { ...returnHistory, transactions: [], accounts: { ZQ1: [evening(friday), evening(saturday)] } },
    market: { ...returnData.market, now: '2029-12-29T18:00:00-05:00', indexHistory: [{ day: friday, close: 80 }] },
    freshness: { ...sample.freshness, tradingDays: [friday, '2029-12-31'] },
  };
  const shown = words(whole(weekend as never));
  assert.match(shown, /\(SPY\): 80\.00 on 2029-12-28 , 80\.00 on 2029-12-28 , with dividends and splits /);
});

test('known money from outside vanishes for another reason, or an unknown part has the reason of another', () => {
  const [first, second, ...rest] = returnHistory.accounts.ZQ1;
  assert.ok(first && second);
  const shows = (moved: object, one: object = {}, two: object = {}) => {
    const history = {
      ...returnHistory,
      accounts: { ZQ1: [{ ...first, ...one }, { ...second, ...two }, ...rest] },
      transactions: [{ account: 'ZQ1', date: '2029-01-03', ...moved }],
    };
    return words(whole({ ...returnData, history } as never)).split('worked out?')[2] ?? '';
  };
  const withdrawal = { kind: 'withdrawal', amount: 5 };
  const unknown = shows(withdrawal, { cash: null });
  assert.match(
    unknown,
    /Value on 2028-12-31 — .*2028-12-31 cash unknown Value on 2029-12-31 \$100\.00 Money from outside -\$5\.00 Gain/,
  );
  const transfer = { kind: 'transfer-in', symbol: 'ZQA', quantity: 1 };
  const both = shows(transfer, {}, { shares: { ZQA: 2 } });
  assert.match(both, /Money from outside — .*2029-01-03 shares transferred without market value Gain/);
  assert.match(both, /Gain: [^—]*— .*2029-01-02 shares do not add up/);
});

test('the lead over the S&P 500 is the difference to SPY that the page Performance shows', () => {
  const [, year] = calculate(sample).returns;
  const { difference } = performance(sample, 'year');
  assert.ok(difference);
  same(year?.leads.SPY, difference);
});

test('missing or malformed evenings cannot turn one account’s history into a portfolio return', () => {
  const { accounts } = sample.history;
  const latest = accounts.ZQ2?.at(-1);
  assert.ok(latest && accounts.ZQ2);
  for (const evenings of [[], accounts.ZQ2.slice(0, -1), [{ ...latest, day: '2029-02-29' }]]) {
    const { returns } = calculate({
      ...sample,
      history: { ...sample.history, accounts: { ...accounts, ZQ2: evenings } },
    });
    same(
      returns.map(({ value }) => value),
      Array(3).fill({ value: null, reason: 'Incomplete account history.' }),
    );
  }
});

test('the percent of the day starts from an evening of an earlier week, or is lost when none is missing', () => {
  const { accounts } = sample.history;
  const { ZQ1 } = accounts;
  const last = ZQ1?.at(-1);
  assert.ok(ZQ1 && last);
  const day = last.day;
  const shares = (evenings: readonly object[], more: Partial<Parameters<typeof calculate>[0]> = {}) => {
    const history = { ...sample.history, recorded: { ...accounts, ZQ1: evenings as typeof ZQ1 } };
    const result = calculate({ ...sample, history, ...more });
    const { dayShare, dayChange } = result.total;
    const [first, ...others] = result.sections.map(({ heading }) => heading);
    return { total: dayShare, dayChange, first, others: others.map((one) => one.dayShare), day: result.day };
  };
  const whole = shares(ZQ1);
  assert.ok(typeof whole.first?.dayShare === 'number');
  assert.equal(sample.freshness.tradingDays.at(-1), day);

  const reason = `The evening of ${day} is missing, so the day has no percent.`;
  const earlier = ZQ1.slice(0, -1);
  const unvalued = { ...last, holdings: null };
  for (const evenings of [
    earlier,
    ZQ1.slice(0, 1),
    [...earlier, unvalued],
    [],
    [unvalued],
    [{ ...last, day: '2030-01-02' }],
    [...earlier, { ...last, day: '2030-01-09' }],
  ]) {
    const { total, dayChange, first, others, day } = shares(evenings);
    assert.deepEqual([total, first?.dayShare, day.value], Array(3).fill({ value: null, reason }));
    for (const lead of Object.values(day.leads)) assert.deepEqual(lead, { value: null, reason });
    // The dollars stay, and so does the percent of every other account.
    assert.deepEqual([dayChange, first?.dayChange, others], [whole.dayChange, whole.first.dayChange, whole.others]);
  }

  // After a weekend or a holiday the last trading day is days ago. An evening in between doesn't replace its own.
  const withDays = (tradingDays: string[]) => ({ freshness: { ...sample.freshness, tradingDays } });
  const before = earlier.at(-1)?.day;
  assert.ok(before);
  for (const days of [[before], [before, '2030-01-02', '2030-01-03'], ['2029-02-30', before]]) {
    const own = shares(earlier, withDays(days)).first?.dayShare;
    assert.ok(typeof own === 'number', String(days));
    assert.deepEqual(shares([...earlier, { ...last, holdings: 5 }], withDays(days)).first?.dayShare, own);
    same(shares([last], withDays(days)).first?.dayShare, {
      value: null,
      reason: `The evening of ${before} is missing, so the day has no percent.`,
    });
  }
  // Without a trading day before nobody knows which evening it is. Without the list at all it is the newest.
  for (const days of [[], ['2030-01-02']]) {
    const { total, first } = shares(ZQ1, withDays(days));
    for (const share of [total, first?.dayShare]) same(share, { value: null });
  }
  assert.ok(typeof shares(earlier, { freshness: undefined }).first?.dayShare === 'number');
});

test('late prices refresh every minute like live prices, and closing prices every fifteen minutes', () => {
  assert.equal(refreshPauseMs('open'), 60_000);
  assert.equal(refreshPauseMs('late'), 60_000);
  assert.equal(refreshPauseMs('closed'), 900_000);
});

test('the price line distinguishes live, closing and late sample prices in New York', () => {
  same(calculate(sample).sections[0]?.rows[0], { overnight: 0.01, sinceOpen: -0.005 });
  assert.ok(render().includes('<p>Live prices, 10:58 in New York</p>'));
  assert.ok(render(sampleAt('closed')).includes('<p>Closing prices of Wednesday, January 2</p>'));
  assert.ok(render(sampleAt('late')).includes('<p>Prices of 10:58, the newest we have</p>'));
});

test('broker prices, older prices and suspect quotes explain their marks', () => {
  const { quotes } = sample.market;
  assert.ok(quotes?.ZQA && quotes.ZQB);
  const data = {
    ...sample,
    market: {
      ...sample.market,
      quotes: {
        ...quotes,
        ZQA: { ...quotes.ZQA, suspect: true },
        ZQB: { ...quotes.ZQB, day: '2029-12-31' },
      },
    },
  };
  const html = render(data);
  assert.ok(html.includes('ZQA * (Suspect quote)'));
  assert.ok(html.includes('ZQB * (<time>2029-12-31</time>)'));
  assert.ok(html.includes('ZQE ZQ Index Fund * (Broker price, <time>2029-12-31</time>)'));
  const { sections, total } = calculate(data);
  const rows = sections.flatMap(({ rows }) => rows);
  for (const symbol of ['ZQB', 'ZQE']) {
    same(
      rows.find((row) => row.name === symbol),
      {
        dayChange: { value: null },
        dayShare: { value: null },
        overnight: { value: null },
        sinceOpen: { value: null },
      },
    );
  }
  const change = (symbol: string) => amount(rows.find((row) => row.name === symbol)?.dayChange);
  const first = change('ZQA') + change('ZQC');
  same(sections[0]?.heading.dayChange, { value: first, reason: 'Omitted: ZQB.' });
  same(total?.dayChange, { value: first + change('ZQD'), reason: 'Omitted: ZQ1: ZQB, ZQ2: ZQE.' });
});

test('sample quotes and closing histories never replace the broker value of the fund', () => {
  for (const moment of ['open', 'closed', 'late'] as const) {
    const data = sampleAt(moment);
    assert.equal(data.market.quotes?.ZQE, undefined);
    assert.equal(data.market.histories?.ZQE, undefined);
    const fund = data.holdings.find((one) => one.symbol === 'ZQE');
    assert.ok(fund?.brokerValue);
    const rows = calculate(data).sections.flatMap(({ rows }) => rows);
    same(
      rows.find((row) => row.name === fund.symbol),
      { value: fund.brokerValue, note: 'Broker price, 2029-12-31' },
    );
  }
});

test('sample account values include the last evening cash and reconcile to Total to the cent', () => {
  const { sections, total } = calculate(sample);
  assert.ok(total);
  // Add the unrounded figures before comparing at display precision.
  const cents = (value: number) => Math.round(value * 100);
  assert.deepEqual(
    sections.map(({ heading }) => heading.name),
    Object.keys(sample.history.accounts),
  );
  function measured(figure: Row['dayChange']) {
    return amount(typeof figure === 'number' ? figure : figure?.value);
  }
  let previous = 0;
  for (const { heading, rows } of sections) {
    const evening = sample.history.accounts[heading.name]?.at(-1);
    assert.ok(evening);
    same(rows.at(-1), { name: 'Cash', value: evening.cash, weight: evening.cash / amount(total.value) });
    assert.equal(rows.length, sample.holdings.filter(({ account }) => account === heading.name).length + 1);
    const value = amount(heading.value);
    assert.equal(cents(value), cents(rows.reduce((sum, row) => sum + amount(row.value), 0)));
    const basis = evening.cash + evening.holdings;
    assert.ok(evening.cash > 0);
    previous += basis;
    const change = rows
      .filter((row) => typeof row.dayChange === 'number')
      .reduce((sum, row) => sum + amount(row.dayChange), 0);
    same(value, basis + change);
    same(measured(heading.dayChange), change);
    same(measured(heading.dayShare), change / basis);
  }
  const change = sections.reduce((sum, { heading }) => sum + measured(heading.dayChange), 0);
  same(measured(total.dayChange), change);
  same(measured(total.dayShare), change / previous);
  assert.equal(
    cents(amount(total.value)),
    cents(sections.reduce((sum, { heading }) => sum + amount(heading.value), 0)),
  );
  assert.match(render(), /<tfoot><tr><th scope="row">.*?<span class="wide-only">Total<\/span><\/th>/);
});

test('a holding without an opening price is in neither part of the day nor in their base', () => {
  const { quotes } = sample.market;
  assert.ok(quotes?.ZQB);
  const data = {
    ...sample,
    market: { ...sample.market, quotes: { ...quotes, ZQB: { ...quotes.ZQB, open: null } } },
  };
  const { sections, total } = calculate(data);
  const held = sections.flatMap(({ heading, rows }) => rows.map((row) => ({ ...row, account: heading.name })));
  const sums: [Row, typeof held, string][] = [
    [total, held, 'ZQ1: ZQB, ZQ2: ZQE'],
    ...sections
      .slice(0, 2)
      .map(({ heading, rows }, i): [Row, typeof held, string] => [
        heading,
        rows.map((row) => ({ ...row, account: heading.name })),
        i ? 'ZQE' : 'ZQB',
      ]),
  ];
  for (const [sum, rows, omitted] of sums) {
    const both = rows.filter((row) => typeof row.overnight === 'number' && typeof row.dayChange === 'number');
    assert.ok(both.length);
    const before = both.reduce((all, row) => all + amount(row.value) - amount(row.dayChange), 0);
    const overnight = both.reduce(
      (all, row) => all + amount(row.overnight) * (amount(row.value) - amount(row.dayChange)),
      0,
    );
    const rest = both.reduce((all, row) => all + amount(row.dayChange), 0) - overnight;
    const reason = `Omitted: ${omitted}.`;
    same(sum, {
      overnightDollars: { value: overnight, reason },
      sinceOpenDollars: { value: rest, reason },
      overnight: { value: overnight / before, reason },
      sinceOpen: { value: rest / before, reason },
    });
  }
});

test('a cash-only account counts toward Total and a missing evening leaves it marked partial', () => {
  const [holding] = sample.holdings;
  assert.ok(holding);
  const { sections, total } = calculate({
    holdings: [{ ...holding, quantity: 1, currency: 'USD' }],
    market: { ...market, closes: { [holding.symbol]: close(25) } },
    history: { accounts: { ZQCASH: [{ cash: 50 }] } },
  });
  same(sections[0]?.rows, [{ name: 'Cash', value: 50, weight: { value: null } }]);
  assert.equal(sections[0]?.heading.value, 50);
  assert.deepEqual(sections[1]?.heading.value, { value: 25, reason: 'Omitted: Cash.' });
  assert.deepEqual(total?.value, { value: 75, reason: `Omitted: ${holding.account}: Cash.` });
});

test('an unpriced holding is not zero and its cost does not dilute account or total gain percent', () => {
  const [priced, unpriced, other] = sample.holdings;
  assert.ok(priced && unpriced && other);
  const accounts = Object.keys(sample.history.accounts);
  const [first, second] = accounts;
  assert.ok(first && second);
  const firstCost = 60;
  const secondCost = 80;
  const firstPrice = 80;
  const secondPrice = 90;
  const data = {
    ...sample,
    holdings: [
      { ...priced, account: first, quantity: 1, currency: 'USD', cost: firstCost },
      { ...unpriced, account: first, quantity: 1, currency: 'USD', cost: 900 },
      { ...other, account: second, quantity: 1, currency: 'USD', cost: secondCost },
    ],
    market: {
      ...market,
      closes: {
        [priced.symbol]: close(firstPrice),
        [other.symbol]: close(secondPrice),
      },
    },
  };
  const { sections, total } = calculate(data);
  same(sections[0]?.rows[1], {
    value: { value: null, reason: 'Price unavailable.' },
    gain: { value: null, reason: 'Price unavailable.' },
    cost: 900,
  });
  const omitted = `Omitted: ${unpriced.symbol}.`;
  const firstCash = sample.history.accounts[first]?.at(-1)?.cash;
  const secondCash = sample.history.accounts[second]?.at(-1)?.cash;
  assert.ok(firstCash !== undefined && secondCash !== undefined);
  const share = 20 / firstCost;
  same(sections[0]?.heading, {
    value: { value: firstPrice + firstCash, reason: omitted },
    gain: { value: 20, reason: omitted },
    share: { value: share, reason: omitted },
  });
  const totalOmitted = `Omitted: ${first}: ${unpriced.symbol}.`;
  same(total, {
    value: { value: firstPrice + secondPrice + firstCash + secondCash, reason: totalOmitted },
    gain: { value: 30, reason: totalOmitted },
    share: { value: 30 / (firstCost + secondCost), reason: totalOmitted },
  });
  const html = render(data);
  assert.match(
    html,
    /<details><summary aria-label="—: unavailable"><span>—<\/span><\/summary>Price unavailable\.<\/details>/,
  );
  const percent = (share * 100).toFixed(1);
  assert.ok(html.includes(`: partial sum"><span class="gain">+${percent}%</span>*</summary>${omitted}</details>`));
  assert.match(
    html,
    /<th scope="row">Cash<\/th><td><span>[^<]+<\/span><\/td>(?:<td(?: class="wide-only")?><\/td>){9}<\/tr>(?!<tr[^>]*row-more)/,
  );
});

test('unavailable quotes and evening cash never make an empty sum look like zero', () => {
  const [holding] = sample.holdings;
  assert.ok(holding);
  const { sections, total } = calculate({
    holdings: [holding],
    market: { ...market, closes: {} },
    history: { accounts: { [holding.account]: [{ cash: 100 }, { cash: null }] } },
  });
  same(sections[0]?.rows.at(-1), {
    name: 'Cash',
    value: { value: null, reason: 'Cash unavailable for the last evening.' },
  });
  for (const [heading, omitted] of [
    [sections[0]?.heading, holding.symbol],
    [total, `${holding.account}: ${holding.symbol}`],
  ] as const) {
    same(heading, {
      value: { value: null },
      gain: { value: null },
      share: { value: null, reason: `Gain or its cost basis unavailable. Omitted: ${omitted}.` },
    });
  }
});

test('zero known cost explains the missing gain percent even when a holding is omitted', () => {
  const [priced, unpriced] = sample.holdings;
  assert.ok(priced && unpriced);
  const { sections, total } = calculate({
    ...sample,
    holdings: [
      { ...priced, quantity: 1, currency: 'USD', cost: 0 },
      { ...unpriced, account: priced.account, cost: 100 },
    ],
    market: { ...market, closes: { [priced.symbol]: close(25) } },
  });
  const section = sections.find(({ heading }) => heading.name === priced.account);
  assert.deepEqual(section?.rows[0]?.share, { value: null, reason: 'Cost is zero.' });
  assert.deepEqual(section?.heading.share, { value: null, reason: `Cost is zero. Omitted: ${unpriced.symbol}.` });
  assert.deepEqual(total?.share, {
    value: null,
    reason: `Cost is zero. Omitted: ${priced.account}: ${unpriced.symbol}.`,
  });
});

test('a small gain or loss gets a sign and colour only if it survives display rounding', () => {
  const [holding] = sample.holdings;
  assert.ok(holding);
  const cost = 10;
  const cases = [
    ['ZQFLATUP', 0.004, '', '', '0.00', '0.0'],
    ['ZQFLATDOWN', -0.004, '', '', '0.00', '0.0'],
    ['ZQUP', 0.006, '+', 'gain', '0.01', '0.1'],
    ['ZQDOWN', -0.006, '-', 'loss', '0.01', '0.1'],
  ] as const;
  const html = render({
    ...sample,
    holdings: cases.map(([symbol]) => ({ ...holding, symbol, cost, quantity: 1, currency: 'USD' })),
    market: {
      ...market,
      closes: Object.fromEntries(cases.map(([symbol, gain]) => [symbol, close(cost + gain)])),
    },
  });
  for (const [symbol, , sign, colour, dollars, percent] of cases) {
    const row = html.split(`<span class="wide-only">${symbol}</span></th>`)[1]?.split('</tr>')[0];
    const cell = (text: string, hidden = false) =>
      `<td${hidden ? ' class="wide-only"' : ''}><span${colour ? ` class="${colour}"` : ''}>${sign}${text}</span></td>`;
    assert.ok(row?.includes(cell(`$${dollars}`, true) + cell(`${percent}%`)), row);
  }
});

test('repeated account parameters filter holdings and carry only known names in menu links', async (t) => {
  const feature = list.findFeature(list.features, 'holdings');
  assert.ok(feature);
  t.mock.method(feature, 'page', async () => ({ default: Holdings }));
  const page = await Page({
    params: Promise.resolve({ feature: 'holdings' }),
    searchParams: Promise.resolve(follow('?accounts=ZQ1,ZQUNKNOWN&accounts=ZQ3')),
  });
  const stream = await renderToReadableStream(page);
  await stream.allReady;
  const html = (await text(stream)).replace(returnsPart, '');
  assert.match(html, /href="\/about\?accounts=ZQ1%2CZQ3"/);
  assert.match(html, /<\/nav><div role="status"><\/div><nav/);
  assert.match(firstTable(html), /href="\/holding\?symbol=ZQA&amp;accounts=ZQ1%2CZQ3"/);
  assert.match(firstTable(html), /<span class="wide-only">ZQA<\/span>/);
  assert.match(firstTable(html), /<span class="wide-only">ZQF<\/span>/);
  assert.doesNotMatch(firstTable(html), /<span class="wide-only">ZQD<\/span>/);
  assert.doesNotMatch(html, /ZQUNKNOWN/);
});

test('the last choice of rows and prices is gone on the next visit, or wins over the address', async (t) => {
  const feature = list.findFeature(list.features, 'holdings');
  assert.ok(feature);
  t.mock.method(feature, 'page', async () => ({ default: Holdings }));
  t.after(() => cookies.clear());
  const visit = async (query: Query) => {
    const page = await Page({ params: Promise.resolve({}), searchParams: Promise.resolve(query) });
    const stream = await renderToReadableStream(page);
    await stream.allReady;
    return text(stream);
  };
  for (const link of ['rows=sector&keep=rows', 'prices=close&keep=prices']) {
    const choice = chosen(new URL(`http://zq.example/holdings?${link}`));
    assert.ok(choice);
    cookies.set(choice.name, { value: choice.value });
  }
  const html = await visit({});
  assert.match(html, /<strong>Last close<.*<strong>By sector</);
  assert.deepEqual(choice(html, 'Position'), { rows: 'sector', prices: 'close', group: 'position' });
  assert.match(await visit({ rows: 'kind' }), /<strong>Last close<.*<strong>By kind</);
});

test('holding links preserve selected accounts without reflecting rejected symbols', async (t) => {
  const feature = list.findFeature(list.features, 'holding');
  assert.ok(feature);
  t.mock.method(feature, 'page', async () => ({ default: Holding }));
  async function visit(query: Query) {
    const page = await Page({ params: Promise.resolve({ feature: 'holding' }), searchParams: Promise.resolve(query) });
    const stream = await renderToReadableStream(page);
    await stream.allReady;
    return text(stream);
  }
  for (const query of [{}, { symbol: 'ZQUNKNOWN' }, { symbol: 'ZQA', accounts: 'ZQ2' }]) {
    const html = await visit(query);
    assert.match(html, /Not in this portfolio/);
    assert.doesNotMatch(html, /ZQUNKNOWN/);
  }
  const html = await visit({ symbol: 'ZQD', accounts: 'ZQ2' });
  assert.match(html, /symbol=ZQD&amp;accounts=ZQ2&amp;range=five/);
  assert.match(html, /<h3>Open<\/h3><ul>/);
  assert.match(html, /<h3>Sold<\/h3><ul>/);
  assert.match(html, /<span>—<\/span><\/summary>Missing cost or exchange rate/);
  assert.match(await visit({ symbol: 'ZQE' }), /No price history/);
});

test('a page shows the sample as the portfolio that could not be read', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  t.after(() => {
    delete process.env.METRON_DATABASE_URL;
  });
  process.env.METRON_DATABASE_URL = '';
  const html = renderToStaticMarkup(await Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) }));
  assert.equal(html, '<header><strong>Metron</strong></header><main><p>The portfolio could not be read.</p></main>');
  assert.equal(log.mock.callCount(), 1);
});

test('a slow feature shows loading until its import fails', async (t) => {
  const home = list.findFeature(list.features);
  assert.ok(home);
  const pending = Promise.withResolvers<never>();
  t.mock.method(home, 'page', () => pending.promise);
  const page = await Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) });
  const stream = await renderToReadableStream(createElement('main', null, page));
  const reader = stream.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /Loading/);
  assert.doesNotMatch(first, /Could not show/);
  pending.reject(new Error());
  reader.releaseLock();
  assert.match(await text(stream), /Could not show.*Holdings/);
});

test('the browser policy would block inline styles on the group links', () => {
  assert.doesNotMatch(render(), / style=/);
});

test('the root feature shows column headings and only an empty message when nothing is held', () => {
  assert.equal(list.findFeature(list.features)?.name, 'holdings');
  assert.equal(list.findFeature(list.features, 'holdings'), list.findFeature(list.features));
  const html = render({ ...sample, holdings: [] });
  assert.deepEqual(
    columnLinks(html).map(({ title, attributes }) => [title, attributes?.includes('wide-only')]),
    [
      ['Symbol', false],
      ['Value', false],
      ['Price', true],
      ['Day ($)', true],
      ['Day (%)', false],
      ['Before open ($)', true],
      ['Before open (%)', true],
      ['Since open ($)', true],
      ['Since open (%)', true],
      ['Gain ($)', true],
      ['Gain (%)', false],
    ],
  );
  assert.match(
    html,
    /<td class="wide-only" colSpan="11">No holdings\.<\/td><td class="phone-only" colSpan="4">No holdings\.<\/td>/,
  );
});

test('phone details open from each row name, not from a separate More control', () => {
  const [holding] = sample.holdings;
  assert.ok(holding);
  const { symbol, account } = holding;
  const data = {
    ...sample,
    holdings: [{ ...holding, quantity: 1.25, cost: 80, currency: 'SEK' }],
    market: { now: market.now, closes: {}, rates: { SEK: 0.1 } },
  };
  const html = render(data, choice(render(data), 'Position'));
  const links = columnLinks(html);
  const sharesLink = links.find(({ title }) => title === 'Shares')?.href;
  const costLink = links.find(({ title }) => title === 'Cost')?.href;
  assert.ok(sharesLink && costLink);
  const ids = new Set<string>();
  for (const name of [symbol, account, 'Total']) {
    const [before, after] = html.split(`">${name}</summary></details>`);
    const id = before?.match(
      /<th scope="(?:row|rowgroup)"><details class="phone-only row-toggle"><summary aria-controls="([^"]+)$/,
    )?.[1];
    assert.ok(id);
    ids.add(id);
    const [row, panel] = after?.split('</tr>') ?? [];
    assert.ok(
      row?.includes(
        `<td class="wide-only"><span>1.25</span></td><td class="wide-only"><span>$6.40</span></td><td class="wide-only"><span>$8.00</span></td>`,
      ),
    );
    assert.ok(panel);
    assert.ok(panel.startsWith(`<tr id="${id}" class="phone-only row-more"><td colSpan="4"><dl>`));
    assert.ok(panel.includes(`<dt><a href="${costLink}">Cost</a></dt><dd><span>$8.00</span></dd>`));
    assert.ok(panel.includes(`<dt><a href="${sharesLink}">Shares</a></dt><dd><span>1.25</span></dd>`));
  }
  assert.equal(ids.size, 3);
});

test('missing cost leaves account and total costs partial, even when market values are unavailable', () => {
  const [known, unknown] = sample.holdings;
  assert.ok(known && unknown);
  const { sections, total } = calculate({
    ...sample,
    holdings: [
      { ...known, cost: 80, currency: 'USD' },
      { ...unknown, cost: null, currency: 'USD', account: known.account },
    ],
    market: { now: market.now, closes: {}, rates: {} },
  });
  const section = sections.find(({ heading }) => heading.name === known.account);
  assert.deepEqual(section?.rows[1]?.cost, { value: null, reason: 'Cost unavailable in dollars.' });
  assert.deepEqual(section?.heading.cost, { value: 80, reason: `Omitted: ${unknown.symbol}.` });
  assert.deepEqual(total?.cost, { value: 80, reason: `Omitted: ${known.account}: ${unknown.symbol}.` });
});

test('a small table keeps all its columns and a larger one caps the marked columns at two', () => {
  const figures = ['Value', 'Extra', 'First', 'Second', 'Third'].map((title, index) => ({
    key: title,
    title,
    phone: index >= 2,
    format: 'number' as const,
    get: () => index,
  }));
  const label = { key: 'label', title: 'Label', get: (row: string) => row };
  const props = { sections: [], total: 'Total', empty: 'Empty', query: {} };
  const small = renderToStaticMarkup(
    createElement(Table<string>, { ...props, columns: [label, ...figures.slice(0, 3)] }),
  );
  assert.doesNotMatch(small, /wide-only|phone-only/);
  const large = renderToStaticMarkup(createElement(Table<string>, { ...props, columns: [label, ...figures] }));
  assert.deepEqual(
    columnLinks(large)
      .filter(({ attributes }) => attributes?.includes('wide-only'))
      .map(({ title }) => title),
    ['Extra', 'Third'],
  );
});

test('table links preserve unrelated and repeated query values when changing sort or folds', () => {
  const unrelated = { period: '2028', tag: ['', 'ZQ&+'], note: 'ZQ?#' };
  const sort = { column: 'ZQ column', direction: 'desc' } as const;
  const first = 'ZQ &/?';
  const second = 'ZQ+2';
  let query = follow(writeTableAddress(unrelated, { section: first }));
  query = follow(writeTableAddress(query, { section: second }));
  query = follow(writeTableAddress(query, { sort }));
  assert.deepEqual(readTableAddress(query), { sort, folded: new Set([first, second]) });
  query = follow(writeTableAddress(query, { section: first }));
  assert.deepEqual(readTableAddress(query), { sort, folded: new Set([second]) });
  for (const [key, value] of Object.entries(unrelated)) assert.deepEqual(query[key], value);
});

test('value sorting keeps unknown values and cash last in each section without moving account headings or Total', () => {
  const [holding] = sample.holdings;
  const [first, second] = Object.keys(sample.history.accounts);
  assert.ok(holding && first && second);
  const data = {
    ...sample,
    holdings: [
      { ...holding, symbol: 'ZQHIGH', quantity: 1, currency: 'USD', account: first },
      { ...holding, symbol: 'ZQUNKNOWN', quantity: 1, currency: 'USD', account: first },
      { ...holding, symbol: 'ZQLOW', quantity: 1, currency: 'USD', account: first },
      { ...holding, symbol: 'ZQOTHER', quantity: 1, currency: 'USD', account: second },
    ],
    market: { ...market, closes: { ZQLOW: close(8), ZQOTHER: close(25), ZQHIGH: close(50) } },
  };
  const value = (html: string) => columnLinks(html).find(({ title }) => title === 'Value');
  const original = render(data);
  const ascending = render(data, follow(value(original)?.href));
  const descending = render(data, follow(value(ascending)?.href));
  const sections = (html: string) =>
    [...firstTable(html).matchAll(/<tbody>(.*?)<\/tbody>/g)].map(([, body]) => [
      body?.match(/<th scope="rowgroup">.*?<\/span>(.*?)<\/a>/)?.[1],
      [...(body?.matchAll(/<th scope="row">(?:<details.*?<span class="wide-only">)?([^<]+)/g) ?? [])].map(
        (match) => match[1],
      ),
    ]);
  for (const [html, direction, known] of [
    [ascending, 'ascending', ['ZQLOW', 'ZQHIGH']],
    [descending, 'descending', ['ZQHIGH', 'ZQLOW']],
  ] as const) {
    assert.deepEqual(sections(html), [
      [first, [...known, 'ZQUNKNOWN', 'Cash']],
      [`${second} * (Stale shares as of <time>${sample.freshness.sharesAsOf.ZQ2}</time>)`, ['ZQOTHER', 'Cash']],
    ]);
    assert.equal(value(html)?.attributes, ` aria-sort="${direction}"`);
    assert.equal(html.match(/<tfoot><tr>.*?<\/tr>/)?.[0], original.match(/<tfoot><tr>.*?<\/tr>/)?.[0]);
  }
  const invalid = render(data, follow(writeTableAddress({}, { sort: { column: 'ZQmissing', direction: 'asc' } })));
  assert.deepEqual(sections(invalid), sections(original));
  assert.doesNotMatch(invalid, /aria-sort=/);
});

test('folding a section hides only its rows and leaves its heading and figures available to reopen it', () => {
  const query = follow(writeTableAddress({ period: '2028' }, { sort: { column: 'symbol', direction: 'desc' } }));
  const original = render(sample, query);
  const first =
    /<tbody><tr><th scope="rowgroup">.*?<a href="([^"]+)" aria-expanded="true" class="wide-only">.*?<\/th>(.*?)<\/tr>/.exec(
      original,
    );
  assert.ok(first);
  const foldedQuery = follow(first[1]);
  assert.equal(foldedQuery.period, query.period);
  assert.deepEqual(readTableAddress(foldedQuery).sort, readTableAddress(query).sort);
  const folded = render(sample, foldedQuery);
  const closed =
    /<tbody><tr><th scope="rowgroup">.*?<a href="([^"]+)" aria-expanded="false" class="wide-only">.*?<\/th>(.*?)<\/tr>(.*?)<\/tbody>/.exec(
      folded,
    );
  assert.ok(closed?.[3]);
  assert.equal(closed[2], first[2]);
  assert.doesNotMatch(closed[3], /<th scope="row">/);
  assert.equal((firstTable(folded).match(/aria-expanded="true" class="wide-only"/g) ?? []).length, 1);
  assert.ok(closed[3].includes(`<a href="${closed[1]}" aria-expanded="false">Show holdings in `));
  assert.equal(render(sample, follow(closed[1])), original);
});

const choice = (html: string, label: string) => follow(html.match(new RegExp(`href="([^"]+)">${label}</a>`))?.[1]);

test('combined views neither duplicate symbols nor drop cash or position value', () => {
  const [first] = sample.holdings;
  const other = sample.holdings.find((row) => row.account !== first?.account);
  assert.ok(first && other);
  const data = { ...sample, holdings: [...sample.holdings, { ...first, account: other.account, quantity: 2 }] };
  const cents = (value: number) => Math.round(value * 100);
  const expected = cents(amount(calculate(data).total?.value));
  for (const mode of ['account', 'symbol', 'kind', 'sector'] as const) {
    const { sections, total } = calculate(data, mode);
    const rows = sections.flatMap((section) => section.rows);
    assert.equal(cents(rows.reduce((sum, row) => sum + amount(row.value), 0)), expected);
    assert.equal(cents(sections.reduce((sum, { heading }) => sum + amount(heading.value), 0)), expected);
    assert.equal(cents(amount(total?.value)), expected);
    for (const { heading, rows } of sections) {
      const positions = rows.filter((row) => row.shares !== undefined);
      assert.equal(
        heading.shares,
        positions.length ? positions.reduce((sum, row) => sum + amount(row.shares), 0) : undefined,
      );
    }
    assert.equal(
      total?.shares,
      data.holdings.reduce((sum, row) => sum + row.quantity, 0),
    );
    const matching: Row[] = rows.filter(({ name }) => name === first.symbol);
    assert.equal(matching.length, mode === 'account' ? 2 : 1);
    if (mode !== 'account') assert.equal(matching[0]?.shares, first.quantity + 2);
    const named: string | undefined = { kind: first.kind, sector: 'Technology', account: '', symbol: '' }[mode];
    if (named)
      assert.ok(sections.find(({ heading }) => heading.name === named)?.rows.some((row) => row.name === first.symbol));
  }
});

test('the largest sector is first, one without a value comes after them, and no sector is last before the cash', () => {
  const [holding] = sample.holdings;
  const quote = sample.market.quotes?.ZQA;
  assert.ok(holding && quote);
  const values = { ZQX: 30, ZQY: 50, ZQZ: 20, ZQN: 90, ZQM: 0 };
  const data = {
    ...sample,
    holdings: Object.entries(values).map(([symbol, quantity]) => ({ ...holding, symbol, quantity: quantity || 1 })),
    market: {
      ...sample.market,
      closes: {},
      quotes: Object.fromEntries(
        Object.entries(values).flatMap(([symbol, value]) =>
          value ? [[symbol, { ...quote, previous: 1, last: 1 }]] : [],
        ),
      ),
    },
    portfolio: {
      ...sample.portfolio,
      securities: {
        ZQM: { kind: 'stock', sector: 'Energy' },
        ZQZ: { kind: 'stock', sector: 'Industrials' },
        ZQX: { kind: 'stock', sector: 'Technology' },
        ZQY: { kind: 'stock', sector: 'Technology' },
        ZQN: { kind: 'fund', sector: null },
      },
    },
  };
  const names = calculate(data, 'sector').sections.map(({ heading }) => heading.name);
  assert.deepEqual(names, ['Technology', 'Industrials', 'Energy', 'No sector', 'Cash balances']);
  // A sort is inside a sector, and the sectors stay where they are.
  const rows = (direction: string) => {
    const html = render(data, { rows: 'sector', sort: 'value', direction }).split('<table')[1] ?? '';
    return [...html.matchAll(/>(Technology|Industrials|ZQ[XYZ])</g)]
      .map(([, name]) => name)
      .filter((name, i, all) => all.indexOf(name) === i);
  };
  assert.deepEqual(rows('asc'), ['Technology', 'ZQX', 'ZQY', 'Industrials', 'ZQZ']);
  assert.deepEqual(rows('desc'), ['Technology', 'ZQY', 'ZQX', 'Industrials', 'ZQZ']);
});

test('the page at the last close is the one that the evening would show, and only an open market has the choice', () => {
  const query = { rows: 'kind', group: 'position', sort: 'value', direction: 'desc', accounts: ['ZQ1', 'ZQ2'] };
  const closing = { ...query, prices: 'close' };
  assert.deepEqual(choice(whole(sample, query), 'Last close'), { ...closing, keep: 'prices' });
  const html = whole(sample, closing);
  const market = { ...sample.market, quotes: null, indexQuote: null };
  const evening = { ...sample, market };
  const choices = /<p class="choices">Prices.*?<\/p>/;
  const same = (page: string) =>
    page.replace(choices, '').replaceAll('prices=close&amp;', '').replaceAll('&amp;prices=close', '');
  assert.equal(same(html), whole(evening, query));
  assert.match(html, /<p>Closing prices of /);
  assert.deepEqual(choice(html, 'Live'), { ...query, prices: 'live', keep: 'prices' });
  const row = calculate(evening)
    .sections.flatMap(({ rows }) => rows)
    .find(({ name }) => name === 'ZQA');
  const newest = sample.market.histories?.ZQA?.at(-1)?.close;
  assert.equal(amount(row?.value), amount(newest) * amount(row?.shares));
  // At another word the page is live. After the close both links are gone, and the address changes nothing.
  assert.match(whole(sample, { prices: 'zqx' }), /<p>Live prices, /);
  const late = { ...sample, market: { ...sample.market, now: '2030-01-02T22:00:00Z' } };
  assert.doesNotMatch(whole(late), choices);
  assert.equal(whole(late, { prices: 'close' }).replaceAll(/\?prices=close(&amp;)?/g, '?'), whole(late));
});

test('no figure counts a kind that is hidden, and the returns, which would, are not shown', () => {
  const everything = calculate(sample);
  const rows = (result: typeof everything) => result.sections.flatMap((section) => section.rows);
  const cents = (value: unknown) => Math.round(amount(value) * 100);
  for (const mode of ['account', 'symbol', 'kind', 'sector'] as const) {
    const result = calculate(sample, mode, ['bond', 'zqx']);
    assert.deepEqual([result.kinds, result.hidden], [['stock', 'bond', 'fund'], ['bond']]);
    assert.ok(!rows(result).some(({ name }) => name === 'ZQB'));
    assert.ok(!result.movers.rows.some(({ name }) => name === 'ZQB'));
    const bond = rows(everything).find(({ name }) => name === 'ZQB');
    assert.equal(cents(result.total.value), cents(everything.total.value) - cents(bond?.value));
    assert.equal(cents(result.total.cash), cents(everything.total.cash));
    const share = rows(result).reduce((sum, row) => sum + amount(row.weight), 0);
    assert.ok(Math.abs(share - 1) < 1e-9);
    // The evening before has the bond in it, and no part of it can be taken out.
    for (const { dayShare } of [result.total, ...result.sections.map(({ heading }) => heading)])
      assert.equal((typeof dayShare === 'object' ? dayShare.value : dayShare) ?? null, null);
  }
  const all = calculate(sample, 'account', ['stock', 'bond', 'fund']);
  assert.deepEqual([all.unknown, cents(all.total.value)], [[], cents(everything.total.cash)]);

  const query = { rows: 'kind', group: 'valuation', sort: 'value', direction: 'desc', accounts: ['ZQ1', 'ZQ2'] };
  const less = choice(whole(sample, query), 'bond');
  assert.deepEqual(less, { ...query, hide: 'bond' });
  const html = whole(sample, less);
  assert.match(html, /Hidden: bond\. The figures leave this kind out\./);
  assert.doesNotMatch(html, /aria-label="Returns"/);
  assert.deepEqual(follow(html.match(/href="([^"]+)" aria-current="true"><strong>bond</)?.[1]), query);
  assert.match(whole(sample, { hide: ['stock', 'bond', 'fund'] }), /so only the cash is left.*>Cash</);
});

test('a registered group renders its total and switching links retain grouping and sorting', () => {
  groups.push({
    name: 'ZQExtra',
    columns: [
      column('count', 'ZQCount', 'number', (row) => row.shares, {
        aggregate: (rows) => ({ shares: rows.length }),
      }),
    ],
  });
  try {
    const query = { sort: 'value', direction: 'desc', tag: ['ZQ&', 'ZQ+'] };
    const kind = { ...query, rows: 'kind' };
    assert.deepEqual(choice(render(sample, query), 'By kind'), { ...kind, keep: 'rows' });
    const chosen = choice(render(sample, kind), 'ZQExtra');
    assert.deepEqual(chosen, { ...kind, group: 'zqextra' });
    const html = render(sample, chosen);
    assert.equal(
      columnLinks(html)
        .map(({ title }) => title)
        .join(','),
      'Symbol,Value,ZQCount',
    );
    const count = sample.holdings.length + Object.keys(sample.history.accounts).length;
    assert.ok(html.split('<tfoot>')[1]?.includes(`<td><span>${count}</span></td>`));
    assert.deepEqual(follow(columnLinks(html)[1]?.href), { ...chosen, direction: 'asc' });
  } finally {
    groups.pop();
  }
});

test('a second group of columns replaces the first, or a click takes the last one or the sort away', () => {
  const wide = (query: Query) => render(sample, query).match(/<p class="choices wide-only">.*?<\/p>/)?.[0] ?? '';
  const narrow = (query: Query) =>
    render(sample, query).match(/<nav aria-label="Columns" class="choices phone-only">.*?<\/nav>/)?.[0] ?? '';
  const heads = (query: Query) =>
    [...render(sample, query).matchAll(/scope="colgroup" colSpan="\d+">([^<]+)</g)].map(([, name]) => name);
  const marked = (html: string) => [...html.matchAll(/<strong>([^<]+)</g)].map(([, name]) => name);
  const click = (html: string, name: string) =>
    follow(html.match(new RegExp(`href="([^"]+)"[^>]*>(?:<strong>)?${name}<`))?.[1]);

  const query = { rows: 'kind', accounts: ['ZQ1', 'ZQ2'], sort: 'value', direction: 'desc' };
  const both = click(wide(query), 'Valuation');
  assert.deepEqual(both, { ...query, group: ['today', 'valuation'] });
  assert.deepEqual(click(narrow(both), 'Trading'), { ...query, group: 'trading' });
  for (const group of [both.group, ['valuation', 'zqx', 'today', 'valuation']]) {
    assert.deepEqual(heads({ group }), ['Today', 'Valuation']);
    for (const links of [wide({ group }), narrow({ group })]) assert.deepEqual(marked(links), ['Today', 'Valuation']);
  }
  for (const group of [undefined, 'zqx', ['zqx', 'zqy']])
    assert.deepEqual([heads({ group }), marked(wide({ group }))], [[], ['Today']]);

  const alone = click(wide(both), 'Today');
  assert.deepEqual([alone.group, heads(alone)], ['valuation', []]);
  assert.equal(click(wide(alone), 'Valuation').group, 'valuation');
  assert.equal(click(wide(both), 'All').group, 'all');
  for (const group of ['all', ['today', 'all']]) {
    assert.deepEqual([heads({ group }), marked(wide({ group }))], [groups.map(({ name }) => name), ['All']]);
    assert.equal(click(wide({ group }), 'Trading').group, 'trading');
  }

  // The gain is a column of the first two groups.
  const names = (query: Query) =>
    [...firstTable(render(sample, query)).matchAll(/aria-label="View ([^"]+)"/g)].map(([, name]) => name);
  let state: Query = { group: 'today', sort: 'gain', direction: 'asc', rows: 'symbol' };
  const sorted = names(state);
  assert.notDeepEqual(sorted, names({ rows: 'symbol' }));
  const clicks = [...groups.slice(1), ...groups.slice(2), groups[0], ...groups.slice(2)];
  for (const { name } of clicks) {
    state = click(wide(state), name);
    assert.deepEqual([names(state), state.sort, state.direction], [sorted, 'gain', 'asc'], name);
  }
});

test('All keeps repeated columns sortable under their own headings and report dates available on tap', () => {
  const html = render(sample, { group: 'all' });
  assert.match(
    html,
    /<p class="choices wide-only">.*href="\?group=all" aria-current="true"><strong>All<\/strong><\/a><\/p>/,
  );
  assert.match(html, /<div class="table-scroll"><table/);
  const panels = [...firstTable(html).matchAll(/class="phone-only row-more">(.*?)<\/tr>/g)].map((match) => match[1]);
  for (const group of groups) {
    assert.ok(html.includes(`<th scope="colgroup" colSpan="${group.columns.length}">${group.name}</th>`));
    assert.ok(panels.some((panel) => panel?.includes(`<dt>${group.name}<a href=`)));
  }
  assert.ok(panels.some((panel) => panel?.includes('Report of <time>')));
  const links = columnLinks(html);
  assert.equal(links.length, 2 + groups.flatMap(({ columns }) => columns).length);
  assert.match(
    html,
    /title="Report of 2029-12-31"[^>]*><span>300 M<\/span><\/summary>Report of <time>2029-12-31<\/time>/,
  );
  assert.match(html, /<span>1 B<\/span>/);
  assert.match(html, /<span>2\.5<\/span>/);
  assert.match(html, /<span class="gain">\+25\.0%<\/span>/);
  assert.match(html, /<span>—<\/span><\/summary>a fund/);
});

test('each view shows one combined move and counts a partial symbol once', () => {
  const [first] = sample.holdings;
  const quote = sample.market.quotes?.ZQA;
  assert.ok(first && quote);
  const second = { ...first, account: 'ZQ2', quantity: 3 };
  const data = {
    ...sample,
    holdings: [{ ...first, quantity: 2 }, second],
    market: { ...sample.market, quotes: { [first.symbol]: { ...quote, previous: 10, last: 11 } } },
  };
  for (const rows of ['account', 'symbol', 'kind', 'sector']) {
    const moves = render(data, { rows }).split('</table>')[1]?.split('</section>')[0];
    assert.ok(moves);
    assert.deepEqual(moves.match(/<dt>.*?<\/dt>/g), [`<dt>${first.symbol}</dt>`]);
    assert.match(moves, /\+\$5\.00<.*\+10\.0%/);
    assert.match(moves, /no known change today: 0/);
  }
  const partial = render({
    ...data,
    holdings: [
      { ...first, quantity: 2 },
      { ...second, currency: 'EUR' },
    ],
  });
  assert.match(partial, /<\/table>.*No known moves today\..*no known change today: 1/);
});

test('only the three largest dollar moves on each side appear and flat securities stay out', () => {
  const [holding] = sample.holdings;
  const quote = sample.market.quotes?.ZQA;
  assert.ok(holding && quote);
  const changes = [0, 1, -2, 4, -3, 2, -1, 3, -4];
  const holdings = changes.map((change, i) => ({ ...holding, symbol: `ZQ${i}`, quantity: Math.abs(change) || 1 }));
  const quotes = Object.fromEntries(
    changes.map((change, i) => [`ZQ${i}`, { ...quote, previous: 10, last: 10 + Math.sign(change) }]),
  );
  const data = { ...sample, holdings, market: { ...sample.market, quotes } };
  assert.deepEqual(
    calculate(data).movers?.rows.map((row) => row.dayChange),
    [4, 3, 2, -4, -3, -2],
  );
  assert.match(render({ ...data, holdings: holdings.slice(0, 1) }), /No known moves today\..*no known change today: 0/);
});

test('a held index fund uses the same live price and day percent but keeps returns at the last close', () => {
  const [holding] = sample.holdings;
  assert.ok(holding);
  const data = {
    ...sample,
    holdings: [{ ...holding, symbol: 'SPY', currency: 'USD' }],
    market: {
      ...sample.market,
      quotes: { SPY: { day: '2030-01-02', last: 55, previous: 50 } },
      histories: {
        SPY: [
          { day: '2028-12-28', close: 20 },
          { day: '2028-12-29', close: 40 },
          { day: '2029-12-28', close: 50 },
        ],
      },
    },
  };
  const { funds, sections } = calculate(data);
  const held = sections[0]?.rows[0];
  assert.ok(held);
  same(
    funds.find((row) => row.name === 'SPY'),
    {
      price: held.price,
      dayShare: held.dayShare,
      trading: { returnYear: 0.25, returnTwelveMonths: 1.5 },
    },
  );
  const html = render(data).split('<table')[2];
  assert.ok(html);
  assert.match(
    html,
    /Fund \(index tracked\).*This month at last close.*This year at last close.*Twelve months at last close/,
  );
  assert.match(html, /SPY \(S&amp;P 500\).*\$55\.00.*\+10\.0%.*—.*\+25\.0%.*\+150\.0%/);
  assert.match(html, /DIA \(Dow\).*?—.*?—.*?—.*?—.*?SPY/);
  assert.match(html, /ONEQ \(Nasdaq Composite\).*QQQ \(Nasdaq 100\).*IWM \(Russell 2000\)/);
});

test('a fallback close cannot fill a missing market price or hide a neighboring quote', () => {
  const { funds } = calculate({
    ...sample,
    holdings: [],
    market: {
      ...market,
      closes: { DIA: close(20) },
      indexQuote: sample.market.indexQuote ?? null,
      quotes: { ONEQ: { day: '2030-01-02', last: 50, previous: 40 } },
    },
  });
  same(
    funds.find((row) => row.name === 'DIA'),
    { price: { value: null }, dayShare: { value: null } },
  );
  same(
    funds.find((row) => row.name === 'ONEQ'),
    {
      price: 50,
      dayShare: 0.25,
      trading: { returnYear: null, returnTwelveMonths: null },
    },
  );
});

test('a broker price override cannot leave the same fund showing a live move below the holdings', () => {
  const [holding] = sample.holdings;
  assert.ok(holding);
  const { funds } = calculate({
    ...sample,
    holdings: [{ ...holding, symbol: 'SPY', quantity: 2, currency: 'USD', brokerValue: 20, brokerDay: '2030-01-02' }],
  });
  same(
    funds.find((row) => row.name === 'SPY'),
    { price: 10, dayShare: { value: null }, note: 'Broker price' },
  );
});

test('the sample supplies prices and close returns for every index fund even without holdings', () => {
  const { funds } = calculate({ ...sample, holdings: [] });
  assert.equal(funds.length, 5);
  for (const row of funds) {
    amount(row.price);
    amount(row.dayShare);
    amount(row.trading?.returnYear);
    amount(row.trading?.returnTwelveMonths);
  }
});

test('one missing account cost leaves the combined holding gain unknown', () => {
  const held = sample.holdings.find((one) => one.symbol === 'ZQA');
  assert.ok(held);
  const holdings = [held, { ...held, account: 'ZQ2', cost: null }];
  const html = renderToStaticMarkup(createElement(Holding, { ...sample, holdings, query: { symbol: held.symbol } }));
  const position = html.split('<h2>By account')[0] ?? '';
  assert.doesNotMatch(position, /partial sum/);
  assert.match(position, /<span>—<\/span><\/summary>Omitted: ZQ2/);
});
