import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchAccount, readAccount } from '../src/brokers/snaptrade.ts';
import { accountReturn } from '../src/core/account-return.ts';
import { same } from './same.ts';

const account = { id: 'one', portfolio: 'main', name: 'Account one' };
const date = '2030-04-02T12:00:00Z';
const holdings = { initial_sync_completed: true, last_successful_sync: date };
const sync_status = { holdings, transactions: { initial_sync_completed: true } };
const details = { raw_type: 'Roth IRA', sync_status };
const answers = { now: Date.parse(date) + 3 * 86_400_000, details, transactions: [], balances: [], positions: [] };
const instrument = { kind: 'stock', id: 'one', symbol: 'ZQAA', raw_symbol: 'ZQAA' } as const;
const priced_in = { kind: 'cash', code: 'USD' } as const;
const buy = { type: 'BUY', date, instrument, priced_in, units: '2', amount: '-12', price: '6', id: 'first' };

test('cash equivalents reduce only their own currency and remain in holdings at total cost and value', () => {
  const fund = { instrument, units: '2.5', cost_basis: '4.1', currency: 'CAD', price: '5', cash_equivalent: true };
  const positions = [fund, { ...fund, instrument: { ...instrument, symbol: 'ZQBB' }, cash_equivalent: false }];
  const balances = [
    { currency: { code: 'CAD' }, cash: 20 },
    { currency: { code: 'USD' }, cash: 8 },
  ];
  same(readAccount({ ...answers, positions, balances }, account), {
    account: { ...account, taxType: 'free' },
    day: '2030-04-02',
    holdings: {
      complete: true,
      rows: [
        { symbol: 'ZQAA', quantity: 2.5, cost: 10.25, currency: 'CAD', value: 12.5 },
        { symbol: 'ZQBB', value: 12.5 },
      ],
    },
    cash: [
      { currency: 'CAD', amount: 7.5 },
      { currency: 'USD', amount: 8 },
    ],
  });
});

test('incomplete, unavailable and expired holdings cannot clear an account', () => {
  for (const change of [
    { initial_sync_completed: false },
    { holdings_unavailable: true },
    { last_successful_sync: '2030-04-02T11:59:59Z' },
  ]) {
    const details = { raw_type: 'Traditional IRA', sync_status: { holdings: { ...holdings, ...change } } };
    same(readAccount({ ...answers, details }, account), {
      account: { taxType: 'deferred' },
      day: '2030-04-02',
      holdings: { complete: false },
      transactionsComplete: false,
    });
  }
});

test('two real purchases of the same size at the same time stay two', () => {
  const transactions = [buy, { ...buy, id: 'second' }];
  same(readAccount({ ...answers, transactions }, account), {
    transactionsComplete: true,
    transactions: [
      { kind: 'buy', key: 'first', quantity: 2, price: 6, amount: 12 },
      { kind: 'buy', key: 'second', quantity: 2, price: 6, amount: 12 },
    ],
  });
});

test('the broker reference is the key before their id, which can change', () => {
  const transactions = [{ ...buy, external_reference_id: 'trade-a' }];
  same(readAccount({ ...answers, transactions }, account).transactions, [{ key: 'trade-a' }]);
});

test('rows sharing a broker reference are all kept under their own keys', () => {
  const one = { ...buy, external_reference_id: 'shared' };
  const transactions = [
    { ...one, type: 'REI' },
    { ...one, id: 'income', type: 'DIVIDEND', amount: '12' },
    { ...one, id: 'second' },
    { ...one, id: 'third' },
  ];
  same(readAccount({ ...answers, transactions }, account), {
    transactionsComplete: true,
    transactions: [
      { key: 'shared:reinvest' },
      { key: 'shared:dividend' },
      { key: 'shared:buy:2' },
      { key: 'shared:buy' },
    ],
  });
});

test('a row repeated by overlapping pages is read once', () => {
  same(readAccount({ ...answers, transactions: [buy, { ...buy }] }, account).transactions, [{ key: 'first' }]);
});

test('a row that cannot be read is counted and leaves the rest of the account', () => {
  const transactions = [
    { ...buy, type: 'FEE', amount: '0' },
    { type: 'DIVIDEND', date, instrument, id: 'no-amount' },
    { ...buy, type: 'INTEREST', amount: '0' },
    { ...buy, id: undefined },
    buy,
  ];
  same(readAccount({ ...answers, transactions }, account), {
    holdings: { complete: true },
    cash: [],
    transactions: [{ key: 'first' }],
    transactionsComplete: false,
    skipped: { FEE: 1, DIVIDEND: 1, INTEREST: 1, BUY: 1 },
  });
});

test('a reversed dividend is not recorded as a second one', () => {
  const transactions = ['DIVIDEND', 'SUBSTITUTE_DIVIDEND'].map((type) => ({ ...buy, type, amount: '-3' }));
  same(readAccount({ ...answers, transactions }, account), {
    transactions: [],
    transactionsComplete: false,
    skipped: { DIVIDEND: 1, SUBSTITUTE_DIVIDEND: 1 },
  });
});

test('sales use positive quantities and fees and the SDK transaction id when no other key is available', () => {
  const sale = {
    type: 'SELL',
    transaction_id: 'sale',
    date,
    instrument,
    priced_in,
    amount: '11',
    units: '-2',
    price: '6',
    fee: '-1',
  };
  same(readAccount({ ...answers, transactions: [sale] }, account).transactions, [
    { kind: 'sell', key: 'sale', quantity: 2, price: 6, fees: 1, amount: 11 },
  ]);
});

test('a dividend and its reinvestment leave cash unchanged', () => {
  const transactions = [
    { ...buy, type: 'REI' },
    { ...buy, id: 'income', type: 'DIVIDEND', amount: '12' },
  ];
  const statement = readAccount({ ...answers, transactions }, account);
  same(statement.transactions, [{ kind: 'reinvest' }, { kind: 'dividend' }]);
  const observations = [
    { day: '2030-04-01', holdings: 60, cash: 5, shares: { ZQAA: 10 } },
    { day: '2030-04-02', holdings: 72, cash: 5, shares: { ZQAA: 12 } },
  ];
  same(accountReturn({ observations, transactions: statement.transactions }), { days: [{ addsUp: true, income: 12 }] });
});

for (const [type, amount, kind] of [
  ['SUBSTITUTE_DIVIDEND', '3', 'dividend'],
  ['CAPITAL_GAINS_LONG', '3', 'dividend'],
  ['CAPITAL_GAINS_SHORT', '3', 'dividend'],
  ['INTEREST', '3', 'interest'],
  ['INTEREST', '-3', 'fee'],
  ['CONTRIBUTION', '3', 'deposit'],
  ['WITHDRAWAL', '-3', 'withdrawal'],
  ['FEE', '-3', 'fee'],
  ['TAX', '-3', 'fee'],
  ['FEE', '3', 'interest'],
  ['TAX', '3', 'interest'],
  ['TRANSFER', '3', 'deposit'],
  ['TRANSFER', '-3', 'withdrawal'],
] as const) {
  test(`${type} of ${amount} maps to ${kind} with a positive amount`, () => {
    const one = { ...buy, type, amount, instrument: type === 'TRANSFER' ? null : instrument };
    same(readAccount({ ...answers, transactions: [one] }, account).transactions, [{ kind, amount: 3 }]);
  });
}

test('share transfers follow units even when cash has the opposite sign', () => {
  const transactions = ['EXTERNAL_ASSET_TRANSFER_IN', 'EXTERNAL_ASSET_TRANSFER_OUT', 'TRANSFER', 'TRANSFER'].map(
    (type, index) => ({
      ...buy,
      type,
      id: String(index),
      units: index % 2 ? '-3' : '2',
      amount: index % 2 ? '18' : '-12',
      external_reference_id: String(index),
    }),
  );
  same(readAccount({ ...answers, transactions }, account).transactions, [
    { kind: 'transfer-in', quantity: 2 },
    { kind: 'transfer-out', quantity: 3 },
    { kind: 'transfer-in', quantity: 2 },
    { kind: 'transfer-out', quantity: 3 },
  ]);
});

test('unsupported events and option trades count against completeness without losing readable trades', () => {
  const transactions = ['SPLIT', 'STOCK_DIVIDEND', 'ADJUSTMENT', 'OTHER', 'OTHER', 'BUY_TO_OPEN'].map((type) => ({
    ...buy,
    type,
  }));
  const option = {
    ...buy,
    instrument: {
      kind: 'option',
      id: 'option',
      symbol: 'ZQOP',
      option_type: 'CALL',
      strike_price: '6',
      expiration_date: '2030-05-01',
      multiplier: '100',
      underlying: instrument,
    } as const,
  };
  same(readAccount({ ...answers, transactions: [...transactions, option, buy] }, account), {
    transactionsComplete: false,
    transactions: [{ key: 'first' }],
    skipped: { SPLIT: 1, STOCK_DIVIDEND: 1, ADJUSTMENT: 1, OTHER: 2, BUY_TO_OPEN: 1, BUY: 1 },
  });
});

const request = { accountId: 'one' };
const api = {
  async getUserAccountDetails() {
    return { data: details };
  },
  async getAllAccountPositions() {
    return { data: { results: [] } };
  },
  async getUserAccountBalance() {
    return { data: [] };
  },
  async getAccountTransactions() {
    return { data: { data: [], pagination: {} } };
  },
};

test('pages advance by rows received and the oldest transaction reaches the statement first', async () => {
  const calls: number[] = [];
  const accountInformation = {
    ...api,
    async getAccountTransactions({ offset, limit }: { offset: number; limit: number }) {
      calls.push(offset);
      assert.equal(limit, 1000);
      const data = offset === 0 ? [buy] : offset === 1 ? [{ ...buy, date: '2030-04-01', id: 'older' }] : [];
      return { data: { data, pagination: {} } };
    },
  };
  const result = readAccount(await fetchAccount({ accountInformation }, request), account);
  assert.deepEqual(calls, [0, 1, 2]);
  same(result.transactions, [{ key: 'older' }, { key: 'first' }]);
});

test('a failed request exposes only step and status and leaves the next account readable', async () => {
  const accountInformation = {
    ...api,
    async getUserAccountBalance({ accountId }: typeof request) {
      if (accountId === 'one') throw Object.assign(new Error('private'), { status: 403, responseBody: 'private' });
      return { data: [] };
    },
  };
  const results = await Promise.all(
    ['one', 'two'].map(async (id) =>
      readAccount(await fetchAccount({ accountInformation }, { accountId: id }), { ...account, id }),
    ),
  );
  same(results, [
    {
      day: '2030-04-02',
      holdings: { complete: false },
      cash: null,
      transactionsComplete: false,
      openLots: { complete: false },
    },
    { account: { id: 'two' }, transactionsComplete: true },
  ]);
  assert.deepEqual(results[0]?.error, { step: 'getUserAccountBalance', status: 403 });
  assert.ok(!JSON.stringify(results).includes('private'));
});

test('rate limits share a two minute wait budget across requests', async () => {
  const waits: number[] = [];
  const accountInformation = {
    ...api,
    async getUserAccountDetails(_request: typeof request, options: { validateStatus(status: number): boolean }) {
      assert.ok(options.validateStatus(429));
      return waits.length ? { data: details } : { data: details, status: 429, headers: { 'retry-after': '45' } };
    },
    async getAllAccountPositions() {
      return { data: { results: [] }, status: 429, headers: { 'retry-after': '75' } };
    },
  };
  const result = await fetchAccount({ accountInformation }, request, async (ms) => {
    waits.push(ms);
  });
  assert.deepEqual(waits, [45000, 75000]);
  same(result, { error: { step: 'getAllAccountPositions', status: 429 } });
});

test('a malformed position cannot publish a partial account or disclose the answer', () => {
  const positions = [{ instrument, currency: 'USD', units: 'private' }];
  const result = readAccount({ ...answers, positions, transactions: [buy] }, account);
  same(result, {
    holdings: { complete: false, rows: [] },
    transactions: [],
    transactionsComplete: false,
    cash: null,
    error: { step: 'readAccount', status: null },
  });
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('a missing page cannot pass as the end of a complete history', async () => {
  const accountInformation = {
    ...api,
    async getAccountTransactions() {
      return { data: { data: [], pagination: { total: 1 } } };
    },
  };
  const result = await fetchAccount({ accountInformation }, request);
  assert.deepEqual(result, { error: { step: 'getAccountTransactions', status: null }, lastSync: date });
});
