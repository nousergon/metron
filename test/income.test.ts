import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readTransactions } from '../src/core/transactions.ts';
import { closedInDollars } from '../src/tax/dollars.ts';
import { type IncomeInput, income } from '../src/tax/income.ts';
import { answers, same } from './same.ts';

type Case = {
  case: string;
  input: Omit<IncomeInput, 'transactions'> & { transactions: unknown };
  expected: unknown;
};

const file = answers('income') as { cases: Case[] };

for (const one of file.cases) {
  test(one.case, () => {
    const transactions = readTransactions(one.input.transactions);
    const before = JSON.stringify([transactions, one.input.ratesByDay, one.input.taxDeferredAccounts]);
    const result = income({ ...one.input, transactions });
    assert.equal(JSON.stringify([transactions, one.input.ratesByDay, one.input.taxDeferredAccounts]), before);
    same(result, one.expected);
  });
}

test('a sale with an unknown gain is left out and counted', () => {
  const transactions = readTransactions([
    { date: '2030-01-07', account: 'one', kind: 'transfer-in', symbol: 'ZQAA', quantity: 10 },
    { date: '2030-06-03', account: 'one', kind: 'sell', symbol: 'ZQAA', quantity: 5, price: 20.0 },
    { date: '2030-07-01', account: 'one', kind: 'dividend', symbol: 'ZQAA', amount: 10.0 },
  ]);
  const result = income({ transactions, ratesByDay: {}, taxDeferredAccounts: [] });
  same(result, {
    years: [{ year: 2030, shortTerm: 0, longTerm: 0, dividends: 10, interest: 0, distributions: 0, total: 10 }],
    leftOut: 1,
  });
});

test('a sale in dollars loses its known gain with the day of purchase, or one in euros gets the rate of a guessed day', () => {
  const lot = { account: 'one', symbol: 'ZQAA', acquired: null, closed: '2030-03-04', quantity: 2 };
  const sold = { ...lot, proceeds: 60, cost: 14, gain: 46, term: 'unknown' as const };
  const rates = { EUR: { '2030-01-07': 2 } };
  const result = closedInDollars(
    [
      { ...sold, currency: 'USD' },
      { ...sold, currency: 'EUR' },
    ],
    rates,
  );
  same(result, [
    { proceeds: 60, cost: 14, gain: 46 },
    { proceeds: 120, cost: null, gain: null },
  ]);
});
