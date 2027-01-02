import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readLine } from '../src/data/statement.ts';
import { same } from './same.ts';

const account = { id: 'one', portfolio: 'main', name: 'Account one', taxType: 'taxable' };
const position = { symbol: 'ZQAA', quantity: 6, cost: 60, currency: 'USD' };
const holding = { ...position, value: 75 };
const lot = { ...position, acquired: '2030-01-07' };
const sale = { ...lot, key: 'c1', closed: '2030-03-04', proceeds: 80 };
const deposit = { key: 't1', date: '2030-03-04', kind: 'deposit', amount: 100 };
const statement = {
  type: 'statement',
  source: 'sample',
  day: '2030-06-03',
  account,
  holdings: { complete: true, rows: [holding] },
  cash: [{ currency: 'USD', amount: -40 }],
  transactions: [deposit],
  openLots: { complete: false, rows: [lot] },
  closedLots: [sale],
};
const evening = {
  type: 'evening',
  account: 'one',
  day: '2030-05-31',
  value: 75,
  cost: 60,
  cash: null,
  shares: { ZQAA: -6 },
};

test('transaction keys follow their dates and the account comes from the statement', () => {
  const earlier = { ...deposit, key: 't2', date: '2030-01-01', account: 'other' };
  const input = { ...statement, transactions: [deposit, earlier] };
  const before = structuredClone(input);
  same(readLine(input), {
    ...statement,
    transactions: [earlier, deposit].map((row) => ({ ...row, account: 'one', currency: 'USD' })),
  });
  assert.deepEqual(input, before);
});

test('an empty list only clears positions when complete', () => {
  for (const complete of [false, true]) {
    const empty = { complete, rows: [] };
    same(readLine({ ...statement, holdings: empty, openLots: empty }), { holdings: empty, openLots: empty });
  }
  assert.throws(() => readLine({ ...statement, holdings: { rows: [] } }), /holdings.complete/);
  assert.throws(() => readLine({ ...statement, openLots: { complete: 1, rows: [] } }), /openLots.complete/);
});

test('tax status must be known or explicitly null', () => {
  for (const taxType of ['taxable', 'deferred', 'free', null]) {
    same(readLine({ ...statement, account: { ...account, taxType } }), { account: { taxType } });
  }
  for (const taxType of [undefined, 'unknown']) {
    assert.throws(() => readLine({ ...statement, account: { ...account, taxType } }), /account.taxType/);
  }
});

test('unknown amounts and purchase days survive without becoming zero', () => {
  const input = {
    ...statement,
    holdings: { complete: true, rows: [{ ...holding, cost: null, value: null }] },
    cash: null,
    openLots: { complete: true, rows: [{ ...lot, acquired: null, cost: null }] },
    closedLots: [{ ...sale, acquired: null, cost: null, proceeds: null }],
  };
  same(readLine(input), input);
  const unknown = { ...evening, value: null, cost: null, shares: null };
  assert.deepEqual(readLine(unknown), unknown);
});

test('missing fields cannot stand for unknowns', () => {
  for (const field of Object.keys(statement)) {
    assert.throws(() => readLine({ ...statement, [field]: undefined }), new RegExp(field));
  }
  for (const field of Object.keys(evening)) {
    assert.throws(() => readLine({ ...evening, [field]: undefined }), new RegExp(field));
  }
  for (const field of ['cost', 'acquired', 'proceeds', 'key']) {
    assert.throws(() => readLine({ ...statement, closedLots: [{ ...sale, [field]: undefined }] }), new RegExp(field));
  }
});

test('negative shares and cash survive while zero quantities disappear', () => {
  const short = { ...holding, quantity: -2 };
  same(
    readLine({
      ...statement,
      holdings: { complete: false, rows: [short, { ...holding, quantity: 0 }] },
      openLots: { complete: true, rows: [{ ...lot, quantity: 0 }] },
      closedLots: [{ ...sale, quantity: 0 }],
    }),
    { holdings: { complete: false, rows: [short] }, cash: statement.cash, openLots: { rows: [] }, closedLots: [] },
  );
  assert.deepEqual(readLine({ ...evening, shares: { ...evening.shares, OTHER: 0 } }), evening);
  same(readLine({ ...evening, cash: -5 }), { cash: -5 });
});

test('holdings add by symbol without changing the source or guessing unknown totals', () => {
  const input = { ...statement, holdings: { complete: true, rows: [holding, { ...holding }] } };
  const before = structuredClone(input);
  same(readLine(input), { holdings: { rows: [{ ...holding, quantity: 12, cost: 120, value: 150 }] } });
  assert.deepEqual(input, before);
  const rows = [holding, { ...holding, cost: null, value: null }];
  same(readLine({ ...statement, holdings: { complete: true, rows } }), {
    holdings: { rows: [{ cost: null, value: null }] },
  });
  const offset = { ...holding, quantity: -6 };
  same(readLine({ ...statement, holdings: { complete: true, rows: [holding, offset] } }), { holdings: { rows: [] } });
});

test('a holding has the kind or name of its first row though another disagrees, or of one without shares', () => {
  const read = (...rows: object[]) => {
    const line = readLine({
      ...statement,
      holdings: { complete: true, rows: rows.map((row) => ({ ...holding, ...row })) },
    });
    assert.ok(line.type === 'statement');
    return line.holdings.rows.map(({ name, kind }) => [name, kind]);
  };
  const [bond, fund] = [{ name: 'ZQ Bond', kind: 'bond' }, { kind: 'fund' }];
  for (const [rows, expected] of [
    [[bond], ['ZQ Bond', 'bond']],
    [[{}], [undefined, undefined]],
    [
      [{}, bond],
      ['ZQ Bond', 'bond'],
    ],
    [
      [bond, {}],
      ['ZQ Bond', 'bond'],
    ],
    [
      [bond, fund],
      ['ZQ Bond', 'several'],
    ],
    [
      [fund, bond, bond],
      ['ZQ Bond', 'several'],
    ],
    [
      [{ ...fund, quantity: 0 }, bond],
      ['ZQ Bond', 'bond'],
    ],
    [
      [bond, { ...fund, quantity: 0 }],
      ['ZQ Bond', 'bond'],
    ],
    [[{ name: null, kind: 'other' }], [undefined, undefined]],
  ] as const) {
    assert.deepEqual(read(...rows), [expected]);
  }
  // The sync writes a statement that was read as a line, and the store reads that one.
  const once = readLine({
    ...statement,
    holdings: { complete: true, rows: [bond, fund].map((row) => ({ ...holding, ...row })) },
  });
  assert.deepEqual(readLine(JSON.parse(JSON.stringify(once))), once);
  assert.throws(() => read({ name: ' ' }), /holdings.rows\[0\].name/);
});

test('one holding cannot mix currencies', () => {
  const rows = [holding, { ...holding, currency: 'EUR' }];
  assert.throws(() => readLine({ ...statement, holdings: { complete: true, rows } }), /holdings.*\[1\].*currency/);
});

test('each list drops identical keys only when the rows agree', () => {
  const closed = { ...sale, key: deposit.key };
  same(readLine({ ...statement, transactions: [deposit, { ...deposit }], closedLots: [closed, { ...closed }] }), {
    transactions: [deposit],
    closedLots: [closed],
  });
  assert.throws(
    () => readLine({ ...statement, transactions: [deposit, { ...deposit, amount: 1 }] }),
    /transactions\[1\].key/,
  );
  assert.throws(() => readLine({ ...statement, closedLots: [sale, { ...sale, cost: 1 }] }), /closedLots\[1\].key/);
});

test('invalid fields name the original row without disclosing its contents', () => {
  const invalid = { ...deposit, key: 'private', amount: 'private' };
  assert.throws(() => readLine({ ...statement, transactions: [deposit, invalid] }), {
    message: 'transactions[1].amount is invalid',
  });
  assert.throws(() => readLine({ ...statement, cash: [{ currency: 'private', amount: Infinity }] }), {
    message: 'cash[0].amount must be a finite number',
  });
  assert.throws(() => readLine({ ...evening, shares: { private: NaN } }), {
    message: 'shares[0].quantity must be a finite number',
  });
});

test('an impossible day is rejected even if the calendar would roll it forward', () => {
  assert.throws(() => readLine({ ...evening, day: '2030-02-29' }), /day/);
  const cost = {
    type: 'cost',
    account: 'ZQ1',
    symbol: 'ZQA',
    date: '2030-01-05',
    acquired: '2029-12-03',
    costPerShare: 0,
  };
  assert.deepEqual(readLine(cost), cost);
  assert.throws(() => readLine({ ...cost, acquired: '2029-02-29' }), /acquired/);
  assert.throws(
    () => readLine({ ...statement, closedLots: [{ ...sale, acquired: '2030-04-31' }] }),
    /closedLots.*acquired/,
  );
});
