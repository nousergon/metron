import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type PricesNowInput, pricesNow } from '../src/core/prices-now.ts';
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

test('a fund with one price a day stands still all day, or an estimate skips a day or outlives its own price', () => {
  const [friday, monday, tuesday] = ['2030-05-31', '2030-06-03', '2030-06-04'] as const;
  const closes = (...rows: [string, number][]) => rows.map(([day, close]) => ({ day, close }));
  const quote = { last: 110, open: 105, previous: 100, previous_day: monday, day: tuesday };
  const input = {
    now: '2030-06-04T15:00:00Z',
    indexQuote: quote,
    quotes: { ZQI: quote },
    histories: { ZQI: closes([friday, 90], [monday, 100]), ZQF: closes([friday, 40], [monday, 50]) },
    follows: { ZQF: 'ZQI', ZQNONE: 'ZQI' },
  };
  const fund = (more: Partial<PricesNowInput> = {}) => pricesNow({ ...input, ...more }).prices.ZQF;
  const moved = { last: 55, previous: 50, day: tuesday, from: 'estimate', overnight: 0.05, sinceOpen: 110 / 105 - 1 };
  same(fund(), moved);
  // In the evening the index has its close, and the fund doesn't yet.
  const { ZQI, ZQF } = input.histories;
  const evening = { quotes: {}, histories: { ZQI: [...ZQI, { day: tuesday, close: 110 }], ZQF } };
  same(fund(evening), { ...moved, overnight: null, sinceOpen: null });
  assert.equal(pricesNow(input).prices.ZQNONE, undefined);

  const own = { from: 'close', day: monday, last: 50 };
  const late = { ...input.histories, ZQF: closes([friday, 50]) };
  assert.partialDeepStrictEqual(fund({ histories: late }), { ...own, day: friday });
  assert.partialDeepStrictEqual(fund({ quotes: {} }), own);
  // The other fund has Monday's close and nothing of today, which is no change of today.
  assert.partialDeepStrictEqual(fund({ histories: late, quotes: {} }), { ...own, day: friday });
  assert.partialDeepStrictEqual(fund({ quotes: { ZQI: { ...quote, suspect: true } } }), own);
  assert.partialDeepStrictEqual(fund({ quotes: { ZQI: { ...quote, previous: null } } }), own);
  assert.partialDeepStrictEqual(fund({ follows: { ZQF: 'ZQNONE' } }), own);
  // A day later nothing new came, for the index neither.
  assert.partialDeepStrictEqual(fund({ now: '2030-06-05T15:00:00Z' }), own);
  // Nobody says of which day the price before is.
  const { previous_day: _, ...undated } = quote;
  assert.partialDeepStrictEqual(fund({ quotes: { ZQI: undated } }), own);
  for (const last of [Number.NaN, -110, 0, null as unknown as number])
    assert.partialDeepStrictEqual(fund({ quotes: { ZQI: { ...quote, last } } }), own, `${last}`);
  for (const open of [0, -50, Number.NaN])
    same(fund({ quotes: { ZQI: { ...quote, open } } }), { ...moved, overnight: null, sinceOpen: null });
  // A quote of Monday is no recorded close.
  const quoted = { histories: late, quotes: { ZQI: quote, ZQF: { last: 51, day: monday } } };
  assert.partialDeepStrictEqual(fund(quoted), { from: 'quote', day: monday, last: 51 });
  const priced = { ...input.histories, ZQF: closes([monday, 50], [tuesday, 52]) };
  assert.partialDeepStrictEqual(fund({ histories: priced }), { from: 'close', day: tuesday, last: 52 });
});
