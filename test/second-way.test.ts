import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backwards, type Reported, returned } from '../src/core/second-way.ts';
import type { Transaction } from '../src/core/transactions.ts';
import { sample } from '../src/data/sample.ts';
import { secondWay } from '../src/jobs/second-way.ts';
import type { StoredAccount } from '../src/store/portfolio.ts';
import { same } from './same.ts';

const days = ['2030-01-02', '2030-01-03', '2030-01-04', '2030-01-07'];
const [wednesday = '', thursday = '', friday = '', monday = ''] = days;
const closes = (...all: number[]) => new Map(all.map((close, i) => [days[i] ?? '', close]));
const rates = { SEK: { [friday]: 0.1, [monday]: 0.2 } };

const on = (date: string, one: object) => ({ account: 'ZQ1', currency: 'USD', date, ...one }) as Transaction;
const account = (more: Partial<Reported> = {}): Reported => ({
  day: monday,
  holdings: [],
  cash: [],
  transactions: [],
  ...more,
});
/** Worth 100, 100, 130 and 154, with 20 from outside on Friday. */
const first = account({
  holdings: [{ symbol: 'ZQA', quantity: 8, currency: 'USD', value: 64 }],
  cash: [
    { currency: 'USD', amount: 70 },
    { currency: 'SEK', amount: 100 },
  ],
  transactions: [
    on(wednesday, { kind: 'deposit', amount: 100 }),
    on(thursday, { kind: 'buy', symbol: 'ZQA', quantity: 5, price: 10 }),
    on(friday, { kind: 'split', symbol: 'ZQA', ratio: 2 }),
    on(friday, { kind: 'deposit', amount: 20 }),
    on(friday, { kind: 'dividend', symbol: 'ZQA', amount: 3 }),
    on(friday, { kind: 'fee', amount: 1 }),
    on(friday, { kind: 'exchange', amount: 10, toAmount: 100, toCurrency: 'SEK' }),
    on(monday, { kind: 'sell', symbol: 'ZQA', quantity: 2, price: 5, fees: 2 }),
    on(monday, { kind: 'transfer-in', symbol: 'ZQB', quantity: 1, marketValue: 50 }),
    on(monday, { kind: 'transfer-out', symbol: 'ZQB', quantity: 1, marketValue: 50 }),
  ],
});
const prices = new Map([['ZQA', closes(9, 10, 5.8, 8)]]);
const way = (accounts: Reported[]) => backwards({ accounts, closes: prices, rates, days });

test('a kind of transaction is taken back the wrong way, twice or on another day', () => {
  const points = way([first]);
  same(points, [
    { day: wednesday, value: 100, loose: 0, outside: 0 },
    { day: thursday, value: 100, loose: 0, outside: 0 },
    { day: friday, value: 130, loose: 0, outside: 20 },
    { day: monday, value: 154, loose: 0, outside: 0 },
  ]);
  same(returned(points, wednesday, monday), { change: (130 / 120) * (154 / 130) - 1, loose: 0 });
  // Both accounts have the split, and each has only its own shares.
  const second = account({ ...first, transactions: first.transactions.map((one) => ({ ...one, account: 'ZQ2' })) });
  same(
    way([first, second]).map(({ value }) => value),
    [200, 200, 260, 308],
  );
});

test('a value that nobody can know is given as one', () => {
  const values = (...accounts: Reported[]) => way(accounts).map(({ value }) => value);
  assert.deepEqual(values({ ...first, cash: null }), [null, null, null, null]);
  // The broker lists the past only from Friday.
  const late = first.transactions.filter(({ date }) => date >= friday);
  assert.deepEqual(values({ ...first, transactions: late }).slice(0, 2), [null, null]);
  // Nothing is left before the first deposit, and still nobody knows that nothing was there.
  const empty = account({
    cash: [{ currency: 'USD', amount: 5 }],
    transactions: [on(friday, { kind: 'deposit', amount: 5 })],
  });
  assert.deepEqual(values(first, empty).slice(0, 2), [null, null]);
  assert.deepEqual(values({ ...first, day: friday })[3], null);
  // The rate of an earlier day is not that of this one.
  const kronor = account({
    cash: [{ currency: 'SEK', amount: 5 }],
    transactions: [on(wednesday, { kind: 'fee', amount: 0 })],
  });
  assert.deepEqual(values(kronor), [null, null, 0.5, 1]);
  const paid = on(thursday, { kind: 'deposit', amount: 5, currency: 'SEK' });
  assert.equal(returned(way([{ ...first, transactions: [...first.transactions, paid] }]), wednesday, monday), null);
  const bought = on(friday, { kind: 'buy', symbol: 'ZQA', quantity: 1, amount: undefined });
  assert.equal(values({ ...first, transactions: [bought] })[1], null);
  const unpriced = on(monday, { kind: 'sell', symbol: 'ZQGONE', quantity: 1, price: 5 });
  assert.equal(values({ ...first, transactions: [...late, unpriced] })[2], null);
  const moved = on(monday, { kind: 'transfer-in', symbol: 'ZQA', quantity: 1 });
  assert.equal(returned(way([{ ...first, transactions: [...late, moved] }]), friday, monday), null);
  // Without a price file the newest price of the broker stands in, and the part is named.
  const bond = { symbol: 'ZQBOND', quantity: 2, currency: 'USD', value: 20 };
  const [, , , last] = way([account({ holdings: [bond] })]);
  assert.partialDeepStrictEqual(last, { value: 20, loose: 20 });
});

test('a wrong evening or a wrong return on the pages is the same as the transactions say', () => {
  // The evenings have cash in dollars alone.
  const transactions = first.transactions.filter(({ kind }) => kind !== 'exchange');
  const right = [
    { day: wednesday, holdings: 0, cash: 100, shares: {} },
    { day: thursday, holdings: 50, cash: 50, shares: { ZQA: 5 } },
    { day: friday, holdings: 58, cash: 72, shares: { ZQA: 10 } },
    { day: monday, holdings: 64, cash: 80, shares: { ZQA: 8 } },
  ];
  const run = (evenings: StoredAccount['evenings'], counted: object[] = transactions, more: object = {}) => {
    const holdings = { complete: true, rows: first.holdings };
    const statement = { ...first, holdings, cash: [{ currency: 'USD', amount: 80 }], transactions, ...more };
    const histories = { ZQA: Array.from(prices.get('ZQA') ?? [], ([day, close]) => ({ day, close })) };
    const { evenings: counts, ...returns } = secondWay([{ statement, evenings }] as unknown as StoredAccount[], {
      ...sample,
      market: { ...sample.market, histories },
      freshness: { tradingDays: days, sharesAsOf: {} },
      portfolio: {
        ...sample.portfolio,
        accounts: { ZQ1: evenings.map((one) => ({ ...one, cash: one.cash === null ? null : { USD: one.cash } })) },
        taxTypes: { ZQ1: null },
        holdings: [],
        transactions: [],
        counted: counted as typeof sample.portfolio.transactions,
        ratesByDay: {},
      },
    });
    assert.deepEqual(new Set(Object.keys(returns)), new Set(['month', 'year', 'twelveMonths']));
    return [Object.values(counts), ...new Set(Object.values(returns))];
  };
  const but = (day: string, more: object) => right.map((one) => (one.day === day ? { ...one, ...more } : one));
  assert.deepEqual(run(right), [[4, 0, 0], 'same']);
  assert.deepEqual(run(but(monday, { holdings: 65 })), [[3, 1, 0], 'different']);
  // A gap is not a difference, and the return goes across it.
  assert.deepEqual(run(but(friday, { holdings: null })), [[3, 0, 1], 'same']);
  // The money of the day after counts from the start of the gap on both ways.
  assert.deepEqual(run(but(thursday, { holdings: null })), [[3, 0, 1], 'same']);
  assert.deepEqual(run(but(thursday, { shares: null })), [[4, 0, 0], 'same']);
  // An evening after the broker's last report is counted too, and older shares don't go with newer cash.
  assert.deepEqual(run(right, transactions, { day: friday })[0]?.at(-1), 1);
  const incomplete = { holdings: { complete: false, rows: first.holdings } };
  assert.deepEqual(run(right, transactions, incomplete), [[0, 0, 4], 'unknown']);
  assert.deepEqual(run(but(monday, { cash: null })), [[3, 0, 1], 'unknown']);
  // The pages take the money from outside for a gain.
  const gains = transactions.map((one) => (one.kind === 'deposit' ? { ...one, kind: 'interest' } : one));
  assert.deepEqual(run(right, gains), [[4, 0, 0], 'different']);
});
