import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readTransactions, type Transaction } from '../src/core/transactions.ts';
import { same } from './same.ts';

test('reads every kind, defaults currency and sorts days without moving same-day order', () => {
  const input = [
    { date: '2030-01-09', account: 'brokerage', kind: 'buy', symbol: 'AAA', quantity: 2, price: 10 },
    { date: '2030-01-08', account: 'brokerage', kind: 'dividend', symbol: 'AAA', amount: 3, currency: 'EUR' },
    {
      date: '2030-01-09',
      account: 'brokerage',
      kind: 'sell',
      symbol: 'AAA',
      quantity: 1,
      price: 12,
      amount: 12,
      fees: 1,
    },
    { date: '2030-01-07', account: 'bank', kind: 'interest', amount: 4 },
    { date: '2030-01-07', account: 'bank', kind: 'deposit', amount: 5, symbol: 'CASH' },
    { date: '2030-01-07', account: 'bank', kind: 'withdrawal', amount: 6 },
    { date: '2030-01-07', account: 'bank', kind: 'fee', amount: 7 },
    { date: '2030-01-07', account: 'brokerage', kind: 'reinvest', symbol: 'AAA', quantity: 1, amount: 8 },
    { date: '2030-01-07', account: 'brokerage', kind: 'split', symbol: 'AAA', ratio: 2 },
    {
      date: '2030-01-07',
      account: 'brokerage',
      kind: 'transfer-in',
      symbol: 'AAA',
      quantity: 9,
      costPerShare: 10,
      marketValue: 90,
      acquired: '2029-01-07',
    },
    { date: '2030-01-07', account: 'brokerage', kind: 'transfer-out', symbol: 'AAA', quantity: 1, marketValue: 10 },
    {
      date: '2030-01-07',
      account: 'bank',
      kind: 'exchange',
      currency: 'USD',
      amount: 100,
      toAmount: 90,
      toCurrency: 'EUR',
    },
  ] as const;
  const before = JSON.stringify(input);
  const result = readTransactions(input);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(
    result.map((one) => one.kind),
    [
      'interest',
      'deposit',
      'withdrawal',
      'fee',
      'reinvest',
      'split',
      'transfer-in',
      'transfer-out',
      'exchange',
      'dividend',
      'buy',
      'sell',
    ],
  );
  same(result[0], { currency: 'USD', date: '2030-01-07' });
  same(result[1], { currency: 'USD', symbol: 'CASH' });
  same(result[9], { currency: 'EUR' });
  same(result[8], { currency: 'USD', toCurrency: 'EUR' });
});

test('an unknown kind is an error and not skipped', () => {
  const input = [{ date: '2030-01-07', account: 'a', kind: 'swap', amount: 1 }];
  assert.throws(() => readTransactions(input), /transaction 1 \(index 0\): field "kind" is not a known kind/);
});

test('missing fields and bad numbers are errors', () => {
  assert.throws(
    () => readTransactions([{ date: '2030-01-07', account: 'a', kind: 'dividend', symbol: 'X' }]),
    /transaction 1 \(index 0\): field "amount" is missing/,
  );
  assert.throws(
    () =>
      readTransactions([
        { date: '2030-01-07', account: 'a', kind: 'dividend', symbol: 'X', amount: 1 },
        { date: '2030-01-08', account: 'a', kind: 'split', symbol: 'X', ratio: 0 },
      ]),
    /transaction 2 \(index 1\): field "ratio" must be a positive finite number/,
  );
  assert.throws(
    () => readTransactions([{ date: '2030-01-07', account: 'a', kind: 'buy', symbol: 'X', quantity: -1, amount: 1 }]),
    /transaction 1 \(index 0\): field "quantity" must be a positive finite number/,
  );
  assert.throws(
    () =>
      readTransactions([
        {
          date: '2030-01-07',
          account: 'a',
          kind: 'buy',
          symbol: 'X',
          quantity: 1,
          amount: 1,
          fees: Number.POSITIVE_INFINITY,
        },
      ]),
    /field "fees" must be a positive finite number/,
  );
  assert.throws(
    () => readTransactions([{ date: '2030-01-07', account: 'a', kind: 'buy', symbol: 'X', quantity: 0, amount: 1 }]),
    /field "quantity" must be a positive finite number/,
  );
});

test('a day that does not exist is an error', () => {
  assert.throws(
    () => readTransactions([{ date: '2030-02-30', account: 'a', kind: 'fee', amount: 1 }]),
    /transaction 1 \(index 0\): field "date" is not a real day/,
  );
});

test('an error names no value, symbol or account', () => {
  const secretSymbol = 'INVENTED_SYMBOL_XYZ';
  const secretAccount = 'INVENTED_ACCOUNT_XYZ';
  const input = [
    {
      date: '2030-01-07',
      account: secretAccount,
      kind: 'buy',
      symbol: secretSymbol,
      quantity: -98765,
      amount: 123456,
    },
  ];
  assert.throws(
    () => readTransactions(input),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /transaction 1 \(index 0\): field "quantity"/);
      assert.doesNotMatch(error.message, /INVENTED_SYMBOL_XYZ|INVENTED_ACCOUNT_XYZ|-98765|123456/);
      return true;
    },
  );
});

test('a zero price is allowed only for a purchase that has an amount', () => {
  const result = readTransactions([
    { date: '2030-01-07', account: 'a', kind: 'buy', symbol: 'MMF', quantity: 10, price: 0, amount: 10 },
    { date: '2030-01-07', account: 'a', kind: 'reinvest', symbol: 'MMF', quantity: 10, price: 0, amount: 10 },
  ]);
  assert.equal(result[0]?.kind === 'buy' ? result[0].price : undefined, 0);
  assert.throws(
    () => readTransactions([{ date: '2030-01-07', account: 'a', kind: 'buy', symbol: 'X', quantity: 10, price: 0 }]),
    /field "price" must be a positive finite number/,
  );
});

test('costPerShare can be missing or null', () => {
  const result = readTransactions([
    { date: '2030-01-07', account: 'a', kind: 'transfer-in', symbol: 'X', quantity: 1 },
    { date: '2030-01-07', account: 'a', kind: 'transfer-in', symbol: 'X', quantity: 1, costPerShare: null },
  ]);
  const first = result[0];
  const second = result[1];
  assert.equal(first?.kind === 'transfer-in' ? first.costPerShare : 'wrong', undefined);
  assert.equal(second?.kind === 'transfer-in' ? second.costPerShare : 'wrong', null);
});

test('a bond quantity is divided by 100 only when the price and amount fit a bond trade', () => {
  const result = readTransactions([
    { date: '2030-01-07', account: 'a', kind: 'buy', symbol: 'BOND', quantity: 5000, price: 98, amount: 4900 },
    { date: '2030-01-07', account: 'a', kind: 'buy', symbol: 'STOCK', quantity: 10, price: 20, amount: 200 },
  ]);
  const bond = result[0];
  const stock = result[1];
  assert.equal(bond?.kind === 'buy' ? bond.quantity : undefined, 50);
  assert.equal(stock?.kind === 'buy' ? stock.quantity : undefined, 10);
});

test('the result has the Transaction type', () => {
  const result: Transaction[] = readTransactions([
    { date: '2030-01-07', account: 'a', kind: 'dividend', symbol: 'X', amount: 1 },
  ]);
  assert.equal(result[0]?.kind, 'dividend');
});
