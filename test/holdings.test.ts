import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sample, sampleAt } from '../src/data/sample.ts';
import { calculate, type Row } from '../src/features/holdings/calculate.ts';
import { features, findFeature } from '../src/features/list.ts';
import { type Query, readTableAddress, writeTableAddress } from '../src/parts/table-address.ts';
import { same } from './same.ts';

// Next loads JSX and CSS in production; bundle the page for Node as in scale.test.ts.
const bundle = buildSync({
  stdin: {
    contents: `export { default as Holdings, refreshPauseMs } from './src/features/holdings/page.tsx';
export { groups } from './src/features/holdings/groups/list.ts';
export { Table } from './src/parts/table.tsx';`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  packages: 'external',
  platform: 'node',
  jsx: 'automatic',
  loader: { '.css': 'empty' },
  write: false,
}).outputFiles[0]?.text;
assert.ok(bundle);
const module = { exports: {} };
const load = createRequire(import.meta.url);
// Static rendering runs no effects and has no Next router.
new Function('module', 'require', bundle)(module, (name: string) =>
  name === 'next/navigation' ? { useRouter: () => ({}) } : load(name),
);
const { Holdings, refreshPauseMs, Table, groups } = module.exports as {
  groups: typeof import('../src/features/holdings/groups/list.ts').groups;
  refreshPauseMs: typeof import('../src/features/holdings/page.tsx').refreshPauseMs;
  Holdings: typeof import('../src/features/holdings/page.tsx').default;
  Table: typeof import('../src/parts/table.tsx').Table;
};

const market = { now: sample.market.now, rates: sample.market.rates };

function close(price: number) {
  return { close: price, day: '2029-12-31' };
}

function render(data = sample, query: Query = {}) {
  return renderToStaticMarkup(createElement(Holdings, { ...data, query }));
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

function columnLinks(html: string) {
  return [...html.matchAll(/<th scope="col"([^>]*)><a href="([^"]+)">([^<]+)/g)].map(([, attributes, href, title]) => ({
    title,
    href,
    attributes,
  }));
}

function amount(value: unknown) {
  assert.ok(typeof value === 'number');
  return value;
}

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
  assert.ok(html.includes('ZQB * (2029-12-31)'));
  assert.ok(html.includes('ZQE ZQ Index Fund * (Broker price, 2029-12-31)'));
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
    same(rows.at(-1), { name: 'Cash', value: evening.cash });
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
  for (const row of [...sections.map(({ heading }) => heading), total]) {
    assert.equal(row.overnight, undefined);
    assert.equal(row.sinceOpen, undefined);
  }
  assert.equal(
    cents(amount(total.value)),
    cents(sections.reduce((sum, { heading }) => sum + amount(heading.value), 0)),
  );
  assert.match(render(), /<tfoot><tr><th scope="row">.*?<span class="wide-only">Total<\/span><\/th>/);
});

test('a cash-only account counts toward Total and a missing evening leaves it marked partial', () => {
  const [holding] = sample.holdings;
  assert.ok(holding);
  const { sections, total } = calculate({
    holdings: [{ ...holding, quantity: 1, currency: 'USD' }],
    market: { ...market, closes: { [holding.symbol]: close(25) } },
    history: { accounts: { ZQCASH: [{ cash: 50 }] } },
  });
  same(sections[0]?.rows, [{ name: 'Cash', value: 50 }]);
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
    /<th scope="row">Cash<\/th><td><span>[^<]+<\/span><\/td>(?:<td(?: class="wide-only")?><\/td>){7}<\/tr>(?!<tr[^>]*row-more)/,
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

test('the root feature shows column headings and only an empty message when nothing is held', () => {
  assert.equal(findFeature(features)?.name, 'holdings');
  assert.equal(findFeature(features, 'holdings'), findFeature(features));
  const html = render({ ...sample, holdings: [] });
  assert.deepEqual(
    columnLinks(html).map(({ title, attributes }) => [title, attributes?.includes('wide-only')]),
    [
      ['Symbol', false],
      ['Value', false],
      ['Price', true],
      ['Day ($)', true],
      ['Day (%)', false],
      ['Before open (%)', true],
      ['Since open (%)', true],
      ['Gain ($)', true],
      ['Gain (%)', false],
    ],
  );
  assert.match(
    html,
    /<td class="wide-only" colSpan="9">No holdings\.<\/td><td class="phone-only" colSpan="4">No holdings\.<\/td>/,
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
  const sharesLink = columnLinks(html).find(({ title }) => title === 'Shares')?.href;
  assert.ok(sharesLink);
  const ids = new Set<string>();
  for (const name of [symbol, account, 'Total']) {
    const [before, after] = html.split(`">${name}</summary></details>`);
    const id = before?.match(
      /<th scope="(?:row|rowgroup)"><details class="phone-only row-toggle"><summary aria-controls="([^"]+)$/,
    )?.[1];
    assert.ok(id);
    ids.add(id);
    const panel = after?.split('</tr>')[1];
    assert.ok(panel?.startsWith(`<tr id="${id}" class="phone-only row-more"><td colSpan="4"><dl>`));
    assert.ok(panel?.includes(`<dt><a href="${sharesLink}">Shares</a></dt><dd><span>1.25</span></dd>`));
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
    [...html.matchAll(/<tbody>(.*?)<\/tbody>/g)].map(([, body]) => [
      body?.match(/<th scope="rowgroup">.*?<\/span>([^<]+)/)?.[1],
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
      [second, ['ZQOTHER', 'Cash']],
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
  assert.equal((folded.match(/aria-expanded="true" class="wide-only"/g) ?? []).length, 1);
  assert.ok(closed[3].includes(`<a href="${closed[1]}" aria-expanded="false">Show holdings in `));
  assert.equal(render(sample, follow(closed[1])), original);
});

function choice(html: string, label: string) {
  return follow(html.match(new RegExp(`href="([^"]+)">${label}</a>`))?.[1]);
}

test('every row grouping counts cash once and combined accounts merge positions by symbol', () => {
  const [first] = sample.holdings;
  const other = sample.holdings.find((row) => row.account !== first?.account);
  assert.ok(first && other);
  const extra = { ...first, account: other.account, quantity: 2, cost: 10, name: 'ZQ Security' };
  const data = { ...sample, holdings: [...sample.holdings, extra] };
  assert.match(render(data, choice(render(data), 'All accounts')), new RegExp(`${first.symbol} ZQ Security`));
  const cents = (value: number) => Math.round(value * 100);
  const expected = cents(amount(calculate(data).total?.value));
  for (const mode of ['account', 'symbol', 'kind'] as const) {
    const { sections, total } = calculate(data, mode);
    const rows = sections.flatMap((section) => section.rows);
    assert.equal(cents(rows.reduce((sum, row) => sum + amount(row.value), 0)), expected);
    assert.equal(cents(sections.reduce((sum, section) => sum + amount(section.heading.value), 0)), expected);
    assert.equal(cents(amount(total?.value)), expected);
    assert.equal(rows.filter((row) => row.name === first.symbol).length, mode === 'account' ? 2 : 1);
    if (mode === 'kind')
      assert.ok(
        sections.find(({ heading }) => heading.name === first.kind)?.rows.some(({ name }) => name === first.symbol),
      );
  }
});

test('Position sums shares and weights average cost at section and portfolio level', () => {
  const [first, second] = sample.holdings;
  assert.ok(first && second);
  const small = { ...first, quantity: 1, cost: 10 };
  const large = { ...second, account: first.account, quantity: 3, cost: 90 };
  const position = (holdings: typeof sample.holdings) => render({ ...sample, holdings }, { group: 'position' });
  const weighted = /<td class="wide-only"><span>4<\/span><\/td><td class="wide-only"><span>\$25\.00<\/span><\/td>/g;
  assert.equal([...position([small, large]).matchAll(weighted)].length, 2); // Account heading and Total.
  assert.match(position([small, { ...large, cost: null }]), /Cost or shares unavailable, or shares are zero\./);
});

test('a registered group renders its aggregate and its query links preserve grouping and sorting', () => {
  groups.push({
    name: 'ZQExtra',
    columns: [
      {
        key: 'extra',
        title: 'ZQCount',
        format: 'number',
        get: (row) => row.shares,
        aggregate: (rows) => ({ shares: rows.length }),
      },
    ],
  });
  try {
    const query = { sort: 'value', direction: 'desc', tag: ['ZQ&', 'ZQ+'] };
    const kind = choice(render(sample, query), 'By kind');
    const chosen = choice(render(sample, kind), 'ZQExtra');
    assert.deepEqual(chosen, { ...query, rows: 'kind', group: 'zqextra' });
    const html = render(sample, chosen);
    const links = columnLinks(html);
    assert.equal(links.map(({ title }) => title).join(), 'Symbol,Value,ZQCount');
    const count = sample.holdings.length + Object.keys(sample.history.accounts).length;
    assert.ok(html.split('<tfoot>')[1]?.includes(`<td><span>${count}</span></td>`));
    assert.deepEqual(follow(links[1]?.href), { ...chosen, direction: 'asc' });
  } finally {
    groups.pop();
  }
});
