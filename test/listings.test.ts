import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nameListings } from '../src/data/listings.ts';
import type { Statement } from '../src/data/statement.ts';
import type { StoredAccount } from '../src/store/portfolio.ts';

const symbol = 'ZQC';
const account = { id: 'ZQ1', portfolio: 'ZQMAIN', name: 'ZQ Alpha', taxType: null };
const lot = { symbol, quantity: 1, cost: 10, acquired: '2030-01-04' };
const row = { account: 'ZQ1', symbol };
// The account came with the listing in kronor, sold it, and bought the one in dollars on the same day.
const transactions: Statement['transactions'] = [
  { ...row, key: '1', date: '2030-01-02', kind: 'dividend', currency: 'USD', amount: 1 },
  { ...row, key: '2', date: '2030-01-04', kind: 'buy', currency: 'USD', quantity: 1, price: 10 },
  { ...row, key: '3', date: '2030-01-04', kind: 'sell', currency: 'SEK', quantity: 2, price: 90 },
  { ...row, key: '4', date: '2030-01-07', kind: 'split', currency: 'SEK', ratio: 2 },
  { account: 'ZQ1', key: '5', date: '2030-01-07', kind: 'deposit', currency: 'USD', amount: 5 },
];
const stored: StoredAccount = {
  account,
  statement: {
    type: 'statement',
    source: 'file',
    day: '2030-01-08',
    account,
    holdings: { complete: true, rows: [{ symbol, quantity: 2, cost: 10, currency: 'USD', value: null }] },
    cash: null,
    transactions,
    openLots: { complete: true, rows: [{ ...lot, currency: 'USD' }] },
    closedLots: [{ ...lot, key: '6', closed: '2030-01-04', proceeds: 180, currency: 'SEK' }],
  },
  holdingsDay: '2030-01-08',
  // The broker reported the trades a day late.
  counted: transactions.map((one) => (one.date === '2030-01-04' ? { ...one, date: '2030-01-05' } : one)),
  evenings: ['2030-01-03', '2030-01-04', '2030-01-05'].map((day) => ({
    day,
    holdings: 1,
    cash: 1,
    shares: { ZQC: 1 },
  })),
};

function symbols(one: StoredAccount) {
  const { statement, counted, evenings } = one;
  assert.ok(statement);
  const of = (rows: readonly object[]) => rows.map((each) => ('symbol' in each ? each.symbol : null));
  return {
    holdings: of(statement.holdings.rows),
    lots: of([...statement.openLots.rows, ...statement.closedLots]),
    transactions: of(statement.transactions),
    counted: of(counted),
    evenings: evenings.map(({ shares }) => Object.keys(shares ?? {})[0]),
  };
}

test('two listings of one symbol are added up, or valued at the price of the other', () => {
  const other = 'ZQC USD';
  const dated = [symbol, other, symbol, other, null];
  assert.deepEqual(symbols(nameListings(stored, { ZQC: 'SEK' })), {
    holdings: [other],
    lots: [other, symbol],
    transactions: dated,
    counted: dated,
    evenings: [symbol, symbol, other],
  });
});

test('a dividend in another currency makes a stock of its own, or a symbol without a file mixes two', () => {
  const dollars = { ...stored, statement: stored.statement && { ...stored.statement, closedLots: [] } };
  const sold = ({ key }: { key: string }) => key !== '3';
  const one = {
    ...dollars,
    statement: dollars.statement && { ...dollars.statement, transactions: transactions.filter(sold) },
    counted: stored.counted.filter(sold),
  };
  assert.deepEqual(nameListings(one, { ZQC: 'USD' }), one);
  assert.deepEqual(symbols(nameListings(stored, {})).lots, [symbol, 'ZQC SEK']);
});
