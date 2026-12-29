import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { pricesNow } from '../src/core/prices-now.ts';
import type { Close } from '../src/core/values.ts';
import { sample, sampleAt } from '../src/data/sample.ts';
import { calculate } from '../src/features/holdings/calculate.ts';
import feature from '../src/features/holdings/feature.ts';
import { features, findFeature, show } from '../src/features/list.ts';
import { same } from './same.ts';

// Next loads JSX and CSS in production; bundle the page for Node as in scale.test.ts.
const bundle = buildSync({
  stdin: {
    contents: `export { default as Holdings } from './src/features/holdings/page.tsx';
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
new Function('module', 'require', bundle)(module, createRequire(import.meta.url));
const { Holdings, Table } = module.exports as {
  Holdings: typeof import('../src/features/holdings/page.tsx').default;
  Table: typeof import('../src/parts/table.tsx').Table;
};

function close(price: number) {
  return { close: price, day: '2029-12-31' };
}

function closingPrices(closes: Record<string, Close> = {}) {
  return pricesNow({
    now: '2030-01-01T01:00:00Z',
    indexHistory: [close(50)],
    histories: Object.fromEntries(Object.entries(closes).map(([symbol, price]) => [symbol, [price]])),
  });
}

function render(data: Parameters<typeof Holdings>[0] = sample) {
  return renderToStaticMarkup(createElement(Holdings, data));
}

function amount(value: unknown) {
  const number = typeof value === 'object' && value !== null && 'value' in value ? value.value : value;
  assert.ok(typeof number === 'number');
  return number;
}

test('the sample page describes the selected session rather than the last sample close', async () => {
  const defaultPage = await show({ ...feature, page: async () => ({ default: Holdings }) }, sample);
  assert.match(renderToStaticMarkup(defaultPage), /<p>Live prices, 10:58 in New York<\/p><table/);
  assert.match(render(sampleAt('closed')), /<p>Closing prices of Wednesday, January 2<\/p><table/);
  assert.match(render(sampleAt('late')), /<p>Prices of 10:58, the newest we have<\/p><table/);
  assert.match(
    render({ ...sample, pricing: pricesNow({ now: '2030-01-02T16:00:00Z' }) }),
    /<p>Price timing unavailable<\/p><table/,
  );
});

test('sample live holdings and cash reconcile to the account and total to the cent', () => {
  const { sections, total } = calculate(sample);
  assert.ok(total);
  const cents = (value: number) => Math.round(value * 100);
  assert.deepEqual(
    sections.map(({ heading }) => heading.name),
    Object.keys(sample.history.accounts),
  );
  for (const { heading, rows } of sections) {
    const evening = sample.history.accounts[heading.name]?.at(-1);
    assert.ok(evening);
    assert.deepEqual(rows.at(-1), { name: 'Cash', value: evening.cash });
    assert.equal(rows.length, sample.holdings.filter(({ account }) => account === heading.name).length + 1);
    for (const metric of ['value', 'dayChange', 'gain', 'cost'] as const) {
      const displayed = rows.reduce((sum, row) => {
        const cell = row[metric];
        return (
          sum + (cell === undefined || (typeof cell === 'object' && cell.value === null) ? 0 : cents(amount(cell)))
        );
      }, 0);
      assert.equal(cents(amount(heading[metric])), displayed, metric);
    }
    const live = sample.holdings.find(
      (one) => one.account === heading.name && one.currency === 'USD' && one.kind === 'stock',
    );
    assert.ok(live);
    const price = sample.pricing.prices[live.symbol];
    assert.ok(price);
    same(rows.find((row) => row.name === live.symbol)?.value, price.last * live.quantity);
  }
  for (const metric of ['value', 'dayChange', 'gain', 'cost'] as const) {
    assert.equal(
      cents(amount(total[metric])),
      sections.reduce((sum, { heading }) => sum + cents(amount(heading[metric])), 0),
      metric,
    );
  }
  assert.match(render(), /<tfoot><tr><th scope="row">Total<\/th>/);
});

test('day percent uses the whole previous evening, not invested value or the latest evening', () => {
  const [first, , , second] = sample.holdings;
  assert.ok(first && second && first.account !== second.account);
  const prior = '2029-12-31';
  const day = '2030-01-02';
  const quote = { last: 30, previous: 20, open: 25, day, previous_day: prior };
  const pricing = pricesNow({
    now: `${day}T16:02:00Z`,
    indexQuote: { ...quote, at: `${day}T15:58:00Z` },
    quotes: { [first.symbol]: quote, [second.symbol]: { ...quote, last: 40 } },
  });
  const history = {
    accounts: {
      [first.account]: [
        { day: prior, cash: 50, holdings: 30 },
        { day, cash: 60, holdings: 40 },
      ],
      [second.account]: [{ day: prior, cash: 80, holdings: 40 }],
    },
  };
  const data = {
    holdings: [
      { ...first, quantity: 1 },
      { ...second, quantity: 1 },
    ],
    market: sample.market,
    history,
    pricing,
  };
  const { sections, total } = calculate(data);
  same(sections[0]?.rows[0], { dayChange: 10, dayShare: 0.5, overnight: 0.25, sinceOpen: 0.2 });
  for (const [row, change, previous] of [
    [sections[0]?.heading, 10, 80],
    [sections[1]?.heading, 20, 120],
    [total, 30, 200],
  ] as const) {
    same(row, { dayChange: change, dayShare: change / previous });
    assert.equal(row?.overnight, undefined);
    assert.equal(row?.sinceOpen, undefined);
  }
  history.accounts[second.account]?.splice(0, 1, { day, cash: 80, holdings: 40 });
  const missing = calculate(data);
  assert.deepEqual(missing.sections[1]?.heading.dayShare, {
    value: null,
    reason: 'Previous evening value unavailable.',
  });
  assert.deepEqual(missing.total?.dayShare, { value: null, reason: 'Previous evening value unavailable.' });
});

test('older, broker and suspect prices are marked without dropping known values from sums', () => {
  const { sections, total } = calculate(sample);
  const rows = sections.flatMap(({ rows }) => rows);
  for (const [kind, reason, hasChange] of [
    ['bond', 'Price is from 2029-12-31.', false],
    ['fund', 'Price is from the broker.', false],
    ['foreign', 'Quote is marked suspect.', true],
  ] as const) {
    const held = sample.holdings.find((one) => (kind === 'foreign' ? one.currency === 'SEK' : one.kind === kind));
    assert.ok(held);
    const row = rows.find(({ name }) => name === held.symbol);
    assert.ok(row);
    assert.ok(typeof row.value === 'object' && row.value.value !== null && row.value.reason.includes(reason));
    assert.ok(typeof row.dayChange === 'object' && row.dayChange.reason.includes(reason));
    assert.equal(row.dayChange.value !== null, hasChange);
  }
  assert.ok(
    typeof total?.dayChange === 'object' &&
      total.dayChange.value !== null &&
      total.dayChange.reason.includes('Omitted:'),
  );
  same(
    total.dayChange.value,
    sections.reduce((sum, { heading }) => sum + amount(heading.dayChange), 0),
  );
  const html = render();
  assert.match(
    html,
    /<summary aria-label="\$[^"]+: see note"><span>[^<]+<\/span>\*<\/summary>Quote is marked suspect\.<\/details>/,
  );
});

test('a cash-only account counts toward Total and a missing evening leaves it marked partial', () => {
  const [holding] = sample.holdings;
  assert.ok(holding);
  const { sections, total } = calculate({
    holdings: [{ ...holding, quantity: 1, currency: 'USD' }],
    market: sample.market,
    pricing: closingPrices({ [holding.symbol]: close(25) }),
    history: { accounts: { ZQCASH: [{ day: close(25).day, cash: 50, holdings: 0 }] } },
  });
  assert.deepEqual(sections[0]?.rows, [{ name: 'Cash', value: 50 }]);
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
    pricing: closingPrices({ [priced.symbol]: close(firstPrice), [other.symbol]: close(secondPrice) }),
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
    value: { value: Number((firstPrice + firstCash).toFixed(2)), reason: omitted },
    gain: { value: 20, reason: omitted },
    share: { value: share, reason: omitted },
  });
  const totalOmitted = `Omitted: ${first}: ${unpriced.symbol}.`;
  same(total, {
    value: {
      value: Number((firstPrice + firstCash).toFixed(2)) + Number((secondPrice + secondCash).toFixed(2)),
      reason: totalOmitted,
    },
    gain: { value: 30, reason: totalOmitted },
    share: { value: 30 / (firstCost + secondCost), reason: totalOmitted },
  });
  const html = render(data);
  assert.match(
    html,
    /<details><summary aria-label="—: unavailable"><span>—<\/span><\/summary>Price unavailable\.<\/details>/,
  );
  const percent = (share * 100).toFixed(1);
  assert.ok(html.includes(`: see note"><span class="gain">+${percent}%</span>*</summary>${omitted}</details>`));
  assert.match(
    html,
    /<th scope="row">Cash<\/th><td><span>[^<]+<\/span><\/td><td class="wide-only"><\/td><td><\/td>(?:<td class="wide-only"><\/td>){3}<td><\/td>(?:<td class="wide-only"><\/td>){2}<\/tr>(?!<tr class="phone-only)/,
  );
});

test('unavailable quotes and evening cash never make an empty sum look like zero', () => {
  const [holding] = sample.holdings;
  assert.ok(holding);
  const { sections, total } = calculate({
    holdings: [holding],
    market: sample.market,
    pricing: closingPrices(),
    history: {
      accounts: {
        [holding.account]: [
          { day: '2029-12-30', cash: 100, holdings: 80 },
          { day: '2029-12-31', cash: null, holdings: 80 },
        ],
      },
    },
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
    pricing: closingPrices({ [priced.symbol]: close(25) }),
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
    pricing: closingPrices(Object.fromEntries(cases.map(([symbol, gain]) => [symbol, close(cost + gain)]))),
  });
  for (const [symbol, , sign, colour, dollars, percent] of cases) {
    const row = html.split(`<th scope="row">${symbol}</th>`)[1]?.split('</tr>')[0];
    const cell = (text: string, wide = false) =>
      `<td${wide ? ' class="wide-only"' : ''}><span${colour ? ` class="${colour}"` : ''}>${sign}${text}</span></td>`;
    assert.ok(row?.includes(cell(`$${dollars}`, true) + cell(`${percent}%`)), row);
  }
});

test('the root feature shows column headings and only an empty message when nothing is held', () => {
  assert.equal(findFeature(features)?.name, 'holdings');
  assert.equal(findFeature(features, 'holdings'), findFeature(features));
  const html = render({ ...sample, holdings: [] });
  assert.deepEqual(
    [...html.matchAll(/<th scope="col"(?: class="(wide-only)")?>([^<]+)<\/th>/g)].map(([, wide, title]) => [
      title,
      !!wide,
    ]),
    [
      ['Symbol', false],
      ['Value', false],
      ['Day ($)', true],
      ['Day (%)', false],
      ['Before open (%)', true],
      ['Since open (%)', true],
      ['Gain ($)', true],
      ['Gain (%)', false],
      ['Shares', true],
      ['Cost', true],
    ],
  );
  assert.match(
    html,
    /<td class="wide-only" colSpan="10">No holdings\.<\/td><td class="phone-only" colSpan="4">No holdings\.<\/td>/,
  );
});

test('a holding, its account and Total expose hidden figures through a native disclosure', () => {
  const [holding] = sample.holdings;
  assert.ok(holding);
  const { symbol, account } = holding;
  const data = {
    ...sample,
    holdings: [{ ...holding, quantity: 1.25, cost: 80, currency: 'SEK' }],
    pricing: closingPrices(),
    market: { ...sample.market, rates: { SEK: 0.1 } },
  };
  const html = render(data);
  for (const [name, shares] of [
    [symbol, true],
    [account, false],
    ['Total', false],
  ] as const) {
    const [line, more] = html.split(`>${name}</th>`)[1]?.split('</tr>') ?? [];
    assert.ok(more);
    assert.ok(
      line?.endsWith(
        `<td class="wide-only">${shares ? '<span>1.25</span>' : ''}</td><td class="wide-only"><span>$8.00</span></td>`,
      ),
    );
    assert.ok(
      more.startsWith(
        `<tr class="phone-only row-more"><td colSpan="4"><details><summary class="row-toggle" aria-label="More for ${name}">More</summary>`,
      ),
    );
    assert.match(more, /<dt>Day \(\$\)<\/dt>/);
    assert.match(more, /<dt>Cost<\/dt><dd><span>\$8\.00<\/span>/);
    assert.equal(more.includes('<dt>Shares</dt>'), shares);
    for (const title of ['Before open (%)', 'Since open (%)']) {
      assert.equal(more.includes(`<dt>${title}</dt>`), shares);
    }
  }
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
    pricing: closingPrices(),
    market: { rates: {} },
  });
  const section = sections.find(({ heading }) => heading.name === known.account);
  assert.deepEqual(section?.rows[1]?.cost, { value: null, reason: 'Cost unavailable in dollars.' });
  assert.deepEqual(section?.heading.cost, { value: 80, reason: `Omitted: ${unknown.symbol}.` });
  assert.deepEqual(total?.cost, { value: 80, reason: `Omitted: ${known.account}: ${unknown.symbol}.` });
});

test('a small table keeps all its columns and a larger one caps the marked columns at two', () => {
  const figures = ['Value', 'Extra', 'First', 'Second', 'Third'].map((title, index) => ({
    title,
    phone: index >= 2,
    format: 'number' as const,
    get: () => index,
  }));
  const label = { title: 'Label', get: (row: string) => row };
  const props = { sections: [], total: 'Total', empty: 'Empty' };
  const small = renderToStaticMarkup(
    createElement(Table<string>, { ...props, columns: [label, ...figures.slice(0, 3)] }),
  );
  assert.doesNotMatch(small, /wide-only|phone-only/);
  const large = renderToStaticMarkup(createElement(Table<string>, { ...props, columns: [label, ...figures] }));
  assert.deepEqual(
    [...large.matchAll(/<th scope="col" class="wide-only">([^<]+)<\/th>/g)].map((match) => match[1]),
    ['Extra', 'Third'],
  );
});
