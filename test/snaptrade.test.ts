import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Snaptrade, SnaptradeAuth } from 'snaptrade-typescript-sdk';
import { fetchAccount, readAccount } from '../src/brokers/snaptrade.ts';
import { accountReturn } from '../src/core/account-return.ts';
import { same } from './same.ts';

const account = { id: 'ZQOne', portfolio: 'ZQMain', name: 'ZQ Account One' };
const date = '2030-04-02T12:00:00Z';
const holdings = { initial_sync_completed: true, last_successful_sync: date };
const details = { raw_type: 'Roth IRA', sync_status: { holdings, transactions: { initial_sync_completed: true } } };
const answers = { now: Date.parse(date) + 3 * 86_400_000, details, transactions: [], balances: [], positions: [] };
const instrument = { kind: 'stock', id: 'ZQInstrument', symbol: 'ZQAA', raw_symbol: 'ZQAA' } as const;
const priced_in = { kind: 'cash', code: 'USD' } as const;
const buy = { type: 'BUY', date, instrument, priced_in, units: '2', amount: '-12', price: '6', id: 'ZQBuy' };

test('cash equivalents remain holdings but reduce only cash of their own currency', () => {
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
        { symbol: 'ZQAA.TO', quantity: 2.5, cost: 10.25, currency: 'CAD', value: 12.5 },
        { symbol: 'ZQBB.TO', value: 12.5 },
      ],
    },
    cash: [
      { currency: 'CAD', amount: 7.5 },
      { currency: 'USD', amount: 8 },
    ],
    openLots: { complete: false, rows: [] },
  });
});

test('a foreign holding, its tax lot, purchase and dividend use the same listing symbol', () => {
  const listed = { ...instrument, exchange: 'XPAR', currency: 'EUR' };
  const position = {
    instrument: { ...listed, symbol: 'ZQAA.PA' },
    currency: 'EUR',
    units: '2',
    tax_lots: [{ quantity: '2', cost_basis: '12', original_purchase_date: date }],
  };
  const purchase = { ...buy, instrument: listed, priced_in: { kind: 'cash', code: 'EUR' } as const };
  const dividend = { ...buy, type: 'DIVIDEND', id: 'ZQDividend', amount: '2' };
  const result = readAccount({ ...answers, positions: [position], transactions: [purchase, dividend] }, account);
  same(result, {
    holdings: { rows: [{ symbol: 'ZQAA.PA' }] },
    openLots: { complete: true, rows: [{ symbol: 'ZQAA.PA', quantity: 2, cost: 12, acquired: '2030-04-02' }] },
    transactionsComplete: true,
    transactions: [
      { kind: 'dividend', symbol: 'ZQAA.PA', currency: 'USD' },
      { kind: 'buy', symbol: 'ZQAA.PA', currency: 'EUR' },
    ],
  });
  assert.deepEqual(result.unknownTypes, {});
});

test('USD settlement cannot hide a SnapTrade exchange when the instrument lacks a currency', () => {
  const listed = { ...instrument, exchange: 'XPAR' };
  const dividend = { ...buy, type: 'DIVIDEND', id: 'ZQDividend', amount: '2' };
  for (const payment of [buy, { ...buy, type: 'DIVIDEND', amount: '3' }, { ...buy, type: 'TAX', amount: '-1' }]) {
    const transactions = [{ ...payment, instrument: listed }, dividend];
    same(readAccount({ ...answers, transactions }, account).transactions, [
      { kind: 'dividend', symbol: 'ZQAA.PA', currency: 'USD' },
      { symbol: 'ZQAA.PA', currency: 'USD' },
    ]);
  }
});

test('missing, partial or malformed tax lots do not replace the transaction history or invalidate holdings', () => {
  const position = { instrument, currency: 'USD', units: '2' };
  for (const tax_lots of [[], [{ quantity: '1' }], [{ quantity: '2', cost_basis: 'private value' }]]) {
    const result = readAccount({ ...answers, positions: [{ ...position, tax_lots }], transactions: [buy] }, account);
    same(result, { holdings: { complete: true }, openLots: { complete: false }, transactionsComplete: true });
    assert.ok(!JSON.stringify(result).includes('private value'));
  }
});

test('a dividend can use a later trade’s listing even when the share is no longer held', () => {
  const purchase = {
    ...buy,
    instrument: { ...instrument, currency: 'JPY', exchange: 'XTKS' },
    priced_in: { kind: 'cash', code: 'JPY' } as const,
  };
  const dividend = { ...buy, type: 'DIVIDEND', id: 'ZQDividend', amount: '2' };
  same(readAccount({ ...answers, transactions: [purchase, dividend] }, account).transactions, [
    { kind: 'dividend', symbol: 'ZQAA.T', currency: 'USD' },
    { kind: 'buy', symbol: 'ZQAA.T', currency: 'JPY' },
  ]);
});

test('unmapped SnapTrade exchanges are counted by code without losing readable fallback symbols', () => {
  const listed = { ...instrument, exchange: 'ZQEX' };
  const positions = [
    { instrument, currency: 'USD', units: '1' },
    { instrument: listed, currency: 'CAD', units: '2' },
  ];
  const transactions = [{ ...buy, instrument: listed, priced_in: { kind: 'cash', code: 'CAD' } as const }];
  const result = readAccount({ ...answers, positions, transactions }, account);
  same(result, {
    holdings: {
      rows: [
        { symbol: 'ZQAA', quantity: 1 },
        { symbol: 'ZQAA.TO', quantity: 2 },
      ],
    },
    transactions: [{ kind: 'buy', symbol: 'ZQAA.TO' }],
  });
  assert.deepEqual(result.unknownTypes, { ZQEX: 2 });
});

test('unrecognized account types are not assumed to be taxable', () => {
  for (const [raw_type, taxType] of [
    ['Individual', 'taxable'],
    ['ZQOther', null],
    [null, null],
  ] as const) {
    same(readAccount({ ...answers, details: { ...details, raw_type } }, account), { account: { taxType } });
  }
});

test('cash stays unknown when a cash equivalent cannot be subtracted', () => {
  const fund = { instrument, units: '2', currency: 'CAD', cash_equivalent: true };
  same(readAccount({ ...answers, positions: [fund], balances: [{ currency: { code: 'CAD' }, cash: 8 }] }, account), {
    cash: null,
  });
  same(readAccount({ ...answers, positions: [{ ...fund, price: '5' }] }, account), { cash: null });
});

test('a repeated currency balance is not added to cash a second time', () => {
  const balance = { currency: { code: 'USD' }, cash: 8 };
  same(readAccount({ ...answers, balances: [balance, balance] }, account), {
    holdings: { complete: true },
    cash: null,
  });
});

test('expired or unavailable holdings never become a current complete snapshot', () => {
  for (const change of [
    { initial_sync_completed: false },
    { holdings_unavailable: true },
    { last_successful_sync: '2030-04-02 11:59:59.123456+00:00' },
    { last_successful_sync: '2030-04-06T12:00:00Z' },
    { last_successful_sync: '2030-04-03' },
  ]) {
    const sync_status = { holdings: { ...holdings, ...change } };
    same(readAccount({ ...answers, details: { raw_type: 'Traditional IRA', sync_status } }, account), {
      account: { taxType: 'deferred' },
      day: sync_status.holdings.last_successful_sync.slice(0, 10),
      holdings: { complete: false },
      cash: null,
      transactionsComplete: false,
    });
  }
});

test('a malformed sync date cannot make a never-synced draft complete', () => {
  const bad = { ...holdings, last_successful_sync: '2030-02-30T12:00:00Z' };
  const result = readAccount(
    { ...answers, details: { ...details, sync_status: { ...details.sync_status, holdings: bad } } },
    account,
  );
  same(result, { holdings: { complete: false }, cash: null, transactionsComplete: false });
  assert.notEqual(result.day, '2030-02-30');
});

test('an expired connection cannot declare cached transactions complete', () => {
  const result = readAccount({ ...answers, now: answers.now + 1, transactions: [buy] }, account);
  same(result, { transactionsComplete: false, transactions: [{ key: 'ZQBuy' }] });
});

test('an unfinished transaction sync cannot declare an empty history complete', () => {
  const sync_status = { ...details.sync_status, transactions: { initial_sync_completed: false } };
  const result = readAccount({ ...answers, details: { ...details, sync_status } }, account);
  same(result, { holdings: { complete: true }, transactionsComplete: false });
});

test('distinct keys preserve both purchases even with identical execution details', () => {
  const second = { ...buy, id: 'ZQSecond' };
  // The repeated row can appear at a page boundary. It is not a third fill.
  same(readAccount({ ...answers, transactions: [second, second, buy] }, account), {
    transactionsComplete: true,
    transactions: [
      { kind: 'buy', key: 'ZQBuy', quantity: 2, price: 6, amount: 12 },
      { kind: 'buy', key: 'ZQSecond', quantity: 2, price: 6, amount: 12 },
    ],
  });
});

test('a changed SDK id does not supersede the external reference', () => {
  const first = { ...buy, external_reference_id: 'ZQReference' };
  const second = { ...first, id: 'ZQChanged' };
  for (const one of [first, second]) {
    same(readAccount({ ...answers, transactions: [one] }, account).transactions, [{ key: 'ZQReference' }]);
  }
});

test('same-kind fills sharing a broker key neither invalidate the account nor steal a raw key', () => {
  const first = { ...buy, external_reference_id: 'ZQBuy' };
  const second = { ...buy, units: '3', amount: '-18' };
  const third = { ...first, units: '4', amount: '-24' };
  const reserved = { ...buy, id: 'ZQBuy:2' };
  const transactions = [reserved, third, second, second, first];
  same(readAccount({ ...answers, transactions }, account), {
    transactionsComplete: true,
    transactions: [
      { key: 'ZQBuy', quantity: 2 },
      { key: 'ZQBuy:3', quantity: 3 },
      { key: 'ZQBuy:4', quantity: 4 },
      { key: 'ZQBuy:2', quantity: 2 },
    ],
  });
});

test('fills with the same key and statement fields survive when the broker distinguishes them', () => {
  const first = { ...buy, external_reference_id: 'ZQBuy' };
  const second = { ...first, id: 'ZQSecond' };
  const third = { ...second, transaction_id: 'ZQFillThree' };
  const repeated = { ...third, id: 'ZQChanged' };
  const later = { ...first, date: '2030-04-02T13:00:00Z' };
  const transactions = [later, repeated, third, second, first];
  same(readAccount({ ...answers, transactions }, account), {
    transactionsComplete: true,
    transactions: [
      { key: 'ZQBuy', quantity: 2 },
      { key: 'ZQBuy:2', quantity: 2 },
      { key: 'ZQBuy:3', quantity: 2 },
      { key: 'ZQBuy:4', quantity: 2 },
    ],
  });
});

test('sales use positive sizes and the documented SDK id when wire ids are absent', () => {
  const sale = { ...buy, type: 'SELL', id: undefined, transaction_id: 'ZQSale', amount: '11', units: '-2', fee: '-1' };
  same(readAccount({ ...answers, transactions: [sale] }, account).transactions, [
    { kind: 'sell', key: 'ZQSale', quantity: 2, price: 6, fees: 1, amount: 11 },
  ]);
});

test('a dividend and reinvestment with one broker reference both count and leave cash unchanged', () => {
  const shared = { ...buy, external_reference_id: 'ZQDistribution' };
  const transactions = [
    { ...shared, type: 'REI' },
    { ...shared, type: 'DIVIDEND', amount: '12' },
  ];
  const result = readAccount({ ...answers, transactions }, account);
  same(result, { transactionsComplete: true, transactions: [{ kind: 'dividend' }, { kind: 'reinvest' }] });
  const observations = [
    { day: '2030-04-01', holdings: 60, cash: 5, shares: { ZQAA: 10 } },
    { day: '2030-04-02', holdings: 72, cash: 5, shares: { ZQAA: 12 } },
  ];
  same(accountReturn({ observations, transactions: result.transactions }), { days: [{ addsUp: true, income: 12 }] });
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
  test(`${type} of ${amount} must not be dropped or counted other than as ${kind}`, () => {
    const one = { ...buy, type, amount, instrument: type === 'TRANSFER' ? null : instrument };
    same(readAccount({ ...answers, transactions: [one] }, account).transactions, [{ kind, amount: 3 }]);
  });
}

for (const type of ['EXTERNAL_ASSET_TRANSFER_IN', 'EXTERNAL_ASSET_TRANSFER_OUT', 'TRANSFER']) {
  test(`${type} with a symbol must not use the cash sign or the type suffix`, () => {
    const incoming = { ...buy, type, units: '2', amount: '-12' };
    const outgoing = { ...buy, id: 'ZQOut', type, units: '-3', amount: '18' };
    same(readAccount({ ...answers, transactions: [outgoing, incoming] }, account).transactions, [
      { kind: 'transfer-in', quantity: 2, marketValue: 12 },
      { kind: 'transfer-out', quantity: 3, marketValue: 18 },
    ]);
  });
}

test('unsupported types and options leave readable rows but cannot mark history complete', () => {
  const unsupported = ['SPLIT', 'STOCK_DIVIDEND', 'ADJUSTMENT', 'OTHER', 'OTHER', 'SELL_TO_CLOSE'];
  const option = {
    ...buy,
    instrument: {
      kind: 'option',
      id: 'ZQOption',
      symbol: 'ZQOP',
      option_type: 'CALL',
      strike_price: '6',
      expiration_date: '2030-05-01',
      multiplier: '100',
      underlying: instrument,
    } as const,
  };
  const transactions = [option, ...unsupported.map((type) => ({ ...buy, type })), buy];
  same(readAccount({ ...answers, transactions }, account), {
    holdings: { complete: true },
    transactionsComplete: false,
    transactions: [{ key: 'ZQBuy' }],
    unknownTypes: { SPLIT: 1, STOCK_DIVIDEND: 1, ADJUSTMENT: 1, OTHER: 2, SELL_TO_CLOSE: 1, BUY: 1 },
  });
});

test('a malformed transaction cannot turn into a zero, a USD default, or a complete history', () => {
  const transactions = [{ ...buy, units: ' ' }, { ...buy, priced_in: null }, { ...buy, type: 'private value' }, buy];
  const result = readAccount({ ...answers, transactions }, account);
  same(result, { transactionsComplete: false, transactions: [{ key: 'ZQBuy' }], unknownTypes: { BUY: 2, unknown: 1 } });
  assert.ok(!JSON.stringify(result).includes('private value'));
});

const request = { accountId: account.id };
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

test('a short page is not necessarily the end of history', async () => {
  const offsets: number[] = [];
  const accountInformation = {
    ...api,
    async getAccountTransactions({ offset, limit }: { offset: number; limit: number }) {
      offsets.push(offset);
      assert.equal(limit, 1000);
      const data = offset === 0 ? [buy] : offset === 1 ? [{ ...buy, date: '2030-04-01', id: 'ZQOlder' }] : [];
      return { data: { data, pagination: { offset } } };
    },
  };
  const fetched = await fetchAccount({ accountInformation }, request);
  assert.ok('details' in fetched);
  const result = readAccount({ ...fetched, now: answers.now }, account);
  assert.deepEqual(offsets, [0, 1, 2]);
  same(result.transactions, [{ key: 'ZQOlder' }, { key: 'ZQBuy' }]);
});

test('an incomplete page sequence cannot pass as a complete history', async () => {
  const accountInformation = {
    ...api,
    async getAccountTransactions({ offset }: { offset: number }) {
      return { data: offset === 0 ? { data: [buy], pagination: { total: 2 } } : { data: [], pagination: {} } };
    },
  };
  const result = readAccount(await fetchAccount({ accountInformation }, request), account);
  same(result, {
    transactions: [],
    transactionsComplete: false,
    error: { step: 'getAccountTransactions', status: null },
  });
});

test('an SDK error drops its body and message without stopping other accounts', async () => {
  const accountInformation = {
    ...api,
    async getUserAccountBalance({ accountId }: typeof request) {
      if (accountId === request.accountId) {
        throw Object.assign(new Error('private message'), { status: 403, responseBody: 'private answer' });
      }
      return { data: [] };
    },
  };
  const results = await Promise.all(
    [account.id, 'ZQOther'].map(async (id) => {
      const fetched = await fetchAccount({ accountInformation }, { accountId: id });
      return readAccount({ ...fetched, now: answers.now }, { ...account, id });
    }),
  );
  same(results, [
    {
      day: '2030-04-02',
      holdings: { complete: false, rows: [] },
      cash: null,
      transactions: [],
      transactionsComplete: false,
      openLots: { complete: false, rows: [] },
      error: { step: 'getUserAccountBalance', status: 403 },
    },
    { account: { id: 'ZQOther' }, transactionsComplete: true },
  ]);
  assert.ok(!JSON.stringify(results).includes('private'));
});

test('SDK requests honor Retry-After but cannot spend more than two minutes across steps', async () => {
  const waits: number[] = [];
  let calls = 0;
  const client = new Snaptrade({
    auth: SnaptradeAuth.personalApiKey({ clientId: 'ZQClient', consumerKey: 'ZQKey' }),
    baseOptions: {
      async adapter(config) {
        const limited = ++calls !== 2;
        const status = limited ? 429 : 200;
        assert.ok(config.validateStatus?.(status));
        return {
          config,
          status,
          statusText: '',
          headers: { 'retry-after': waits.length < 1 ? '45' : '75' },
          data: limited ? null : details,
        };
      },
    },
  });
  const result = await fetchAccount(client, request, async (ms) => {
    waits.push(ms);
  });
  assert.deepEqual(waits, [45000, 75000]);
  same(result, { error: { step: 'getAllAccountPositions', status: 429 } });
  assert.equal(calls, 4);
});

test('a malformed position cannot publish a partial account or expose the answer', () => {
  const positions = [{ instrument, currency: 'USD', units: 'private value' }];
  const result = readAccount({ ...answers, positions, transactions: [buy] }, account);
  same(result, {
    holdings: { complete: false, rows: [] },
    transactions: [],
    transactionsComplete: false,
    cash: null,
    error: { step: 'readAccount', status: null },
  });
  assert.ok(!JSON.stringify(result).includes('private value'));
});
