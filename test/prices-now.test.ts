import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type PriceRow, type PricesNowInput, pricesNow } from '../src/core/prices-now.ts';
import { values } from '../src/core/values.ts';
import { answers, same } from './same.ts';

type AnswerFile = {
  cases: {
    case: string;
    input: PricesNowInput;
    expected: unknown;
  }[];
};

const file = answers('prices-now') as AnswerFile;

for (const one of file.cases) {
  test(one.case, () => {
    const before = JSON.stringify(one.input);
    const result = pricesNow(one.input);
    same(result, one.expected);
    assert.equal(JSON.stringify(one.input), before);
  });
}

const indexQuote = {
  last: 507,
  at: '2030-06-04T14:58:00Z',
  day: '2030-06-04',
  previous: 505,
  previous_day: '2030-06-03',
  open: 506,
  currency: 'USD',
};

function stateAt(now: string, at: string, day = '2030-06-04') {
  return pricesNow({
    now,
    indexQuote: { ...indexQuote, at, day },
    quotes: {},
    histories: {},
    indexHistory: [],
  }).state;
}

test('exactly twenty minutes old is open and one second more is late', () => {
  assert.equal(stateAt('2030-06-04T15:00:00Z', '2030-06-04T14:40:00Z'), 'open');
  assert.equal(stateAt('2030-06-04T15:00:00Z', '2030-06-04T14:39:59Z'), 'late');
});

test('a quote up to two minutes in the future is open, and one further is closed', () => {
  assert.equal(stateAt('2030-06-04T15:00:00Z', '2030-06-04T15:02:00Z'), 'open');
  assert.equal(stateAt('2030-06-04T15:00:00Z', '2030-06-04T15:02:01Z'), 'closed');
});

test('New York opens at 9:30 and closes at 16:00 in winter and in summer', () => {
  assert.equal(stateAt('2030-06-04T13:30:00Z', '2030-06-04T13:29:00Z'), 'open');
  assert.equal(stateAt('2030-06-04T20:00:00Z', '2030-06-04T19:59:00Z'), 'closed');
  assert.equal(stateAt('2030-01-15T14:30:00Z', '2030-01-15T14:29:00Z', '2030-01-15'), 'open');
  assert.equal(stateAt('2030-01-15T21:00:00Z', '2030-01-15T20:59:00Z', '2030-01-15'), 'closed');
});

test('a day that ends early is late from twenty minutes after its end', () => {
  const result = pricesNow({
    now: '2030-11-29T18:05:00Z',
    indexQuote: { ...indexQuote, at: '2030-11-29T17:40:00Z', day: '2030-11-29' },
    quotes: {},
    histories: {},
    indexHistory: [],
  });
  assert.equal(result.state, 'late');
  assert.equal(result.at, '2030-11-29T17:40:00Z');
});

test('no quote and no history of the index is closed with no day', () => {
  const empty = { state: 'closed', at: null, day: null, prices: {} };
  same(pricesNow({ now: '2030-06-04T15:00:00Z', indexQuote: null, indexHistory: [] }), empty);
  same(pricesNow({ now: '2030-06-04T15:00:00Z' }), empty);
});

test('a history of one day has a price and no previous', () => {
  same(
    pricesNow({
      now: '2030-06-04T15:00:00Z',
      indexQuote: null,
      histories: { ZQAA: [{ day: '2030-06-04', close: 26 }] },
    }),
    {
      state: 'closed',
      at: null,
      day: null,
      prices: {
        ZQAA: { last: 26, previous: null, day: '2030-06-04', from: 'close', overnight: null, sinceOpen: null },
      },
    },
  );
});

test('a missing or zero open or previous only makes the figures needing it null', () => {
  const result = pricesNow({
    now: '2030-06-04T15:02:00Z',
    indexQuote,
    quotes: {
      ZQAA: { last: 26, day: '2030-06-04', previous: 25, open: 0 },
      ZQBB: { last: 47.5, day: '2030-06-04', previous: 0, open: 48 },
      ZQCC: { last: 26, day: '2030-06-04', open: 25.5 },
    },
  });
  same(result, {
    prices: {
      ZQAA: { last: 26, previous: 25, from: 'quote', overnight: null, sinceOpen: null },
      ZQBB: { last: 47.5, previous: 0, from: 'quote', overnight: null, sinceOpen: 47.5 / 48 - 1 },
      ZQCC: { last: 26, previous: null, from: 'quote', overnight: null, sinceOpen: 26 / 25.5 - 1 },
    },
  });
});

test('a foreign symbol keeps its own day and never decides the state', () => {
  const result = pricesNow({
    now: '2030-06-08T15:00:00Z',
    indexQuote: { ...indexQuote, at: '2030-06-07T20:00:00Z', day: '2030-06-07' },
    quotes: { ZQSE: { last: 35, day: '2030-06-09', previous: 36, open: 36 } },
    histories: { ZQSE: [{ day: '2030-06-06', close: 36 }], ZQXX: [] },
    indexHistory: [{ day: '2030-06-07', close: 508 }],
  });
  assert.equal(result.state, 'closed');
  assert.equal(result.day, '2030-06-07');
  assert.deepEqual(Object.keys(result.prices), ['ZQSE']);
  same(result.prices.ZQSE, { last: 35, day: '2030-06-09', from: 'quote' });
});

test('values says close when the price comes from a close', () => {
  const result = pricesNow({
    now: '2030-06-05T11:00:00Z',
    indexQuote: { ...indexQuote, at: '2030-06-04T20:00:00Z', day: '2030-06-04' },
    quotes: { ZQAA: { last: 26.5, day: '2030-06-04', previous: 25, open: 25.5 } },
    histories: {
      ZQAA: [
        { day: '2030-06-03', close: 25 },
        { day: '2030-06-04', close: 26.4 },
      ],
    },
    indexHistory: [{ day: '2030-06-04', close: 508 }],
  });
  const valued = values({
    holdings: [{ symbol: 'ZQAA', quantity: 10, currency: 'USD' }],
    closes: {},
    quotes: result.prices,
    rates: {},
  });
  same(valued, { holdings: [{ price: 26.4, priceFrom: 'close' }] });
});

test('a symbol named __proto__ keeps its price in JSON and in values', () => {
  const symbol = '__proto__';
  const { prices } = pricesNow({
    now: '2030-06-04T15:02:00Z',
    quotes: { [symbol]: { last: 26, day: '2030-06-04' } },
  });
  assert.equal(JSON.parse(JSON.stringify(prices))[symbol].last, 26);
  const valued = values({
    holdings: [{ symbol, quantity: 10, currency: 'USD' }],
    closes: {},
    quotes: prices,
    rates: {},
  });
  assert.equal(valued.total.value, 260);
});

test('a last close of zero or below is a price, so a holding is worth nothing and the next one rose without end', () => {
  const [one, two, three] = ['2030-06-03', '2030-06-04', '2030-06-05'];
  const priceOf = (rows: PriceRow[]) =>
    pricesNow({ now: '2030-06-05T22:00:00Z', quotes: {}, histories: { ZQAA: rows }, indexHistory: rows });
  for (const bad of [0, -5, Number.NaN]) {
    const newest = priceOf([
      { day: one, close: 40 },
      { day: two, close: 50 },
      { day: three, close: bad },
    ]);
    // The day without a price was a trading day all the same, so the price shows as that of an older day.
    assert.equal(newest.day, three);
    same(newest.prices.ZQAA, { last: 50, previous: 40, day: two });
    const before = priceOf([
      { day: three, close: 50 },
      { day: two, close: bad },
      { day: one, close: 40 },
    ]);
    same(before.prices.ZQAA, { last: 50, previous: null, day: three });
    // The old price is that of another share after a split, and no price at all is none.
    for (const change of [{ split: 2 }, { spin_off: 1.25 }]) {
      const rows = [
        { day: one, close: 40 },
        { day: two, close: bad, ...change },
      ];
      assert.deepEqual(priceOf(rows).prices, {});
      // Neither is a quote from before it, but one of that day or later is.
      const quoted = (day: string) =>
        pricesNow({
          now: '2030-06-05T22:00:00Z',
          quotes: { ZQAA: { last: 30, day, previous: 20 } },
          histories: { ZQAA: rows.toReversed() },
          indexHistory: rows,
        }).prices.ZQAA?.last;
      assert.deepEqual([one, two, three].map(quoted), [undefined, 30, 30]);
    }
    assert.deepEqual(priceOf([{ day: one, close: bad }]).prices, {});
  }
});
