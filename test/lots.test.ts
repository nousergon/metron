import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type EnteredCost, lots, positions } from '../src/core/lots.ts';
import { readTransactions } from '../src/core/transactions.ts';
import { answers, same } from './same.ts';

type Case = {
  case: string;
  input: { transactions: unknown; enteredCosts?: EnteredCost[] };
  expected: unknown;
};

for (const name of ['lots', 'transfers']) {
  const file = answers(name) as { cases: Case[] };
  for (const one of file.cases) {
    test(one.case, () => {
      const transactions = readTransactions(one.input.transactions);
      const before = JSON.stringify([transactions, one.input.enteredCosts]);
      const result = lots(transactions, one.input.enteredCosts);
      assert.deepEqual(lots(transactions, one.input.enteredCosts), result);
      assert.equal(JSON.stringify([transactions, one.input.enteredCosts]), before);
      same(result, one.expected);
    });
  }
}

test('an exchange moves money between dollars and another currency', () => {
  const day = { date: '2030-01-07', account: 'one' };
  const result = lots(
    readTransactions([
      { ...day, kind: 'deposit', amount: 500 },
      { ...day, kind: 'exchange', currency: 'USD', amount: 110, toAmount: 100, toCurrency: 'EUR' },
      { ...day, kind: 'dividend', symbol: 'ZQAA', amount: 7, currency: 'EUR' },
    ]),
  );
  same(result.cash, { one: 390 });
  same(result.otherCash, { one: { EUR: 107 } });
});

test('a position weighs days held by shares and has no cost if one lot has none', () => {
  const buy = { account: 'one', kind: 'buy', symbol: 'ZQAA' };
  const result = lots(
    readTransactions([
      { ...buy, date: '2030-01-01', quantity: 1, price: 10 },
      { ...buy, date: '2030-01-09', quantity: 3, price: 14 },
      { date: '2030-01-09', account: 'two', kind: 'transfer-in', symbol: 'ZQAA', quantity: 2 },
      { ...buy, account: 'two', date: '2030-01-09', quantity: 1, price: 10 },
    ]),
  );
  same(positions(result, '2030-01-11'), [
    { account: 'one', shares: 4, cost: 52, averageCost: 13, firstDay: '2030-01-01', meanDaysHeld: 4 },
    { account: 'two', shares: 3, cost: null, averageCost: null, firstDay: null, meanDaysHeld: null },
  ]);
});

test('a cost in kronor is taken from dollars, or added to them', () => {
  const one = { account: 'one', symbol: 'ZQAA', quantity: 2 };
  const result = lots(
    readTransactions([
      { ...one, date: '2030-01-07', kind: 'buy', price: 10, currency: 'SEK' },
      { ...one, date: '2030-01-08', kind: 'buy', price: 20, currency: 'USD' },
      { ...one, date: '2030-01-09', kind: 'transfer-in', costPerShare: 7, currency: 'SEK' },
      { ...one, date: '2030-02-07', kind: 'sell', price: 30, currency: 'USD' },
    ]),
  );
  same(result.closed, [{ acquired: '2030-01-07', currency: 'USD', proceeds: 60, cost: null, gain: null }]);
  same(result.open, [
    { currency: 'USD', cost: 40 },
    { currency: 'SEK', cost: 14 },
  ]);
  same(positions(result, '2030-02-08'), [{ shares: 4, cost: null, averageCost: null }]);
  const dollars = { open: result.open.slice(0, 1) };
  same(positions(dollars, '2030-02-08'), [{ shares: 2, cost: 40, averageCost: 20 }]);
});

test('shares that only moved count as bought on the day they arrived, and a gain of years as short-term', () => {
  const one = { account: 'one', symbol: 'ZQAA', quantity: 2 };
  const moved = { ...one, date: '2030-01-09', kind: 'transfer-in', costPerShare: 7 };
  const buy = { ...one, date: '2030-01-14', kind: 'buy', price: 10 };
  const sale = { ...one, date: '2030-02-07', kind: 'sell', price: 30 };
  same(lots(readTransactions([moved])).open, [{ acquired: null, quantity: 2, cost: 14 }]);
  for (const costPerShare of [0, 7]) {
    // The shares with a day are sold first, though they came later.
    const { open, closed } = lots(readTransactions([{ ...moved, costPerShare }, buy, sale]));
    same(closed, [{ acquired: '2030-01-14', cost: 20, term: 'short' }]);
    same(open, [{ acquired: null, cost: 2 * costPerShare }]);
    const both = lots(readTransactions([{ ...moved, costPerShare }, buy, { ...sale, quantity: 4 }])).closed;
    same(both[1], { acquired: null, cost: 2 * costPerShare, gain: 60 - 2 * costPerShare, term: 'unknown' });
  }
  const known = lots(readTransactions([{ ...moved, acquired: '2028-01-11' }, buy, sale]));
  same(known.closed, [{ acquired: '2028-01-11', cost: 14, term: 'long' }]);
});

test('less than 1e-9 of a share is never bought, sold or brought back by a split', () => {
  const one = { account: 'one', symbol: 'ZQAA' };
  const result = lots(
    readTransactions([
      { ...one, date: '2030-01-07', kind: 'buy', quantity: 1e-6, price: 10 },
      { ...one, date: '2030-01-08', kind: 'buy', quantity: 10_000, price: 1 },
      { ...one, date: '2030-02-04', kind: 'split', ratio: 0.0001 },
      { ...one, date: '2030-03-04', kind: 'split', ratio: 10_000 },
      { ...one, date: '2030-04-01', kind: 'buy', quantity: 1e-10, price: 2, fees: 1 },
      { ...one, date: '2030-06-03', kind: 'sell', quantity: 1e-10, price: 2, fees: 1 },
      { ...one, date: '2030-06-03', kind: 'sell', quantity: 1, price: 2 },
    ]),
  );
  same(
    result.closed.map((part) => part.acquired),
    ['2030-01-08'],
  );
  same(
    result.open.map((lot) => lot.quantity),
    [9999],
  );
  same(result.cash, { one: -9998.00001 });
});
