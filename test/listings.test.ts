import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountReturn } from '../src/core/account-return.ts';
import { nameListings } from '../src/data/listings.ts';
import type { Statement } from '../src/data/statement.ts';
import type { StoredAccount } from '../src/store/portfolio.ts';

const account = { id: 'ZQ1', portfolio: 'ZQMAIN', name: 'ZQ Alpha', taxType: null };
const day = '2030-01-04';
const row = { account: 'ZQ1', symbol: 'ZQC', date: day };
const dividend = { ...row, key: 'paid', kind: 'dividend', currency: 'USD', amount: 1 } as const;

function stored(
  currency: string,
  transactions: Statement['transactions'],
  closedLots: Statement['closedLots'],
  shares: Record<string, number>[],
): StoredAccount {
  const position = { symbol: 'ZQC', quantity: 1, cost: 10, currency };
  return {
    account,
    statement: {
      type: 'statement',
      source: 'file',
      day,
      account,
      holdings: { complete: true, rows: [{ ...position, value: null }] },
      cash: null,
      transactions,
      openLots: { complete: true, rows: [{ ...position, acquired: day }] },
      closedLots,
    },
    holdingsDay: day,
    counted: transactions,
    evenings: shares.map((each, index) => ({ day: `2030-01-0${index + 3}`, holdings: 20, cash: 0, shares: each })),
  };
}

function symbols({ statement, counted, evenings }: StoredAccount) {
  assert.ok(statement);
  const of = (rows: readonly object[]) => rows.map((each) => ('symbol' in each ? each.symbol : null));
  const { holdings, openLots, closedLots, transactions } = statement;
  return {
    positions: of([...holdings.rows, ...openLots.rows, ...closedLots]),
    transactions: of(transactions),
    counted: of(counted),
    evenings: evenings.map(({ shares }) => Object.keys(shares ?? {})),
  };
}

test('a stock is valued at the price of its listing in another currency, or a dividend makes a second stock', () => {
  const one = stored('SEK', [dividend], [], [{ ZQC: 1 }]);
  assert.deepEqual(nameListings(one, { ZQC: 'SEK' }), one);
  const name = 'ZQC/SEK';
  const named = { positions: [name, name], transactions: [name], counted: [name], evenings: [[name]] };
  assert.deepEqual(symbols(nameListings(one, { ZQC: 'USD' })), named);
  assert.deepEqual(symbols(nameListings(one, {})), named);
});

test('a change from one listing to the other gives one the splits of the other, or breaks the return', () => {
  const old = { symbol: 'ZQC', quantity: 4, cost: 10, currency: 'SEK', acquired: null };
  const change = stored(
    'USD',
    [
      { ...row, key: 'split', kind: 'split', currency: 'SEK', ratio: 2 },
      { ...row, key: 'bought', kind: 'buy', currency: 'USD', quantity: 1, price: 20 },
      { ...row, key: 'sold', kind: 'sell', currency: 'SEK', quantity: 4, price: 50 },
    ],
    [{ ...old, key: 'sold:1', closed: day, proceeds: 200 }],
    [{ ZQC: 2 }, { ZQC: 1 }],
  );
  const named = nameListings(change, { ZQC: 'SEK' });
  const mixed = 'ZQC/mixed';
  assert.deepEqual(symbols(named), {
    positions: ['ZQC/USD', 'ZQC/USD', 'ZQC'],
    transactions: ['ZQC', 'ZQC/USD', 'ZQC'],
    counted: [mixed, mixed, mixed],
    evenings: [[mixed], [mixed]],
  });
  const observations = named.evenings.map(({ day, shares }) => ({ day, holdings: 20, cash: 0, shares: shares ?? {} }));
  const result = accountReturn({ observations, transactions: named.counted, ratesByDay: { SEK: { [day]: 0.1 } } });
  // The shares add up. Only the cash doesn't, which the evenings here leave at zero.
  assert.equal(result.reason, `${day} value does not add up`);
});

test('a stock that is named like a listing shares its name', () => {
  const one = stored('SEK', [], [], [{ ZQC: 1, 'ZQC/SEK': 2 }]);
  assert.deepEqual(nameListings(one, { ZQC: 'USD' }).evenings[0]?.shares, { 'ZQC/SEK': 1, 'ZQC/SEK/USD': 2 });
});
