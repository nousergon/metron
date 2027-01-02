import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountReturn, together } from '../src/core/account-return.ts';
import type { Transaction } from '../src/core/transactions.ts';
import { readTransactions } from '../src/core/transactions.ts';
import { answers, same } from './same.ts';

type Case = {
  case: string;
  input: Omit<Parameters<typeof accountReturn>[0], 'transactions'> & { transactions: unknown };
  expected: { days: { to: string; addsUp: boolean }[] };
};

for (const name of ['whole-account', 'currencies']) {
  const file = answers(name) as { cases: Case[] };
  for (const one of file.cases) {
    test(one.case, () => {
      const input = { ...one.input, transactions: readTransactions(one.input.transactions) };
      const before = structuredClone(input);
      const result = accountReturn(input);
      same(result, one.expected, { moneyWeightedPerYear: 1e-6 });
      const failed = one.expected.days.find((day) => !day.addsUp);
      if (failed) assert.ok(result.reason?.includes(failed.to));
      else assert.equal(result.reason, null);
      assert.deepEqual(input, before);
    });
  }
}

const first = { day: '2030-01-01', holdings: 100, cash: 10, shares: { ZQAA: 5 } };
const last = { ...first, day: '2030-01-03' };
const transfer = { date: '2030-01-02', symbol: 'ZQAA', quantity: 5, account: 'one' };

test('one unknown cash balance makes combined cash unknown', () => {
  assert.equal(together([{ ...first, cash: null }, first]).cash, null);
});

test('shares moved between accounts bring no outside money to the two together', () => {
  const empty = { ...first, holdings: 0, shares: {} };
  const observations = [together([first, empty]), together([{ ...empty, day: last.day }, last])];
  const transactions = readTransactions([
    { ...transfer, kind: 'transfer-out', marketValue: 100 },
    { ...transfer, kind: 'transfer-in', marketValue: 100, account: 'two' },
  ]);
  same(observations[0], { ...first, cash: 20 });
  same(accountReturn({ observations, transactions }), { days: [{ outsideMoney: 0, price: 0 }], afterCosts: 0 });
});

test('a split recorded by each of two accounts is applied once', () => {
  const observations = [
    together([first, first]),
    together([last, last].map((one) => ({ ...one, shares: { ZQAA: 10 } }))),
  ];
  const split = { date: transfer.date, symbol: 'ZQAA', kind: 'split', ratio: 2 };
  const transactions = readTransactions([
    { ...split, account: 'one' },
    { ...split, account: 'two' },
  ]);
  same(accountReturn({ observations, transactions }), { days: [{ addsUp: true }], reason: null });
});

test('accounts given in another order are no change of cash source', () => {
  const ledger = { ...first, cashFrom: 'ledger' };
  const statement = { ...first, cashFrom: 'statement' };
  const later = [statement, ledger].map((one) => ({ ...one, day: last.day }));
  const observations = [together([ledger, statement]), together(later)];
  same(accountReturn({ observations, transactions: [] }), { afterCosts: 0, reason: null });
});

test('a change of cash source breaks an otherwise balanced period', () => {
  const observations = [
    { ...first, cashFrom: 'ledger' },
    { ...last, cashFrom: 'statement' },
  ];
  const result = accountReturn({ observations, transactions: [] });
  same(result, { afterCosts: null, days: [{ return: null, price: null }] });
  assert.match(result.reason ?? '', /cash/);
});

test('a transfer without a market value cannot be counted as a gain', () => {
  const observations = [first, { ...last, holdings: 200, shares: { ZQAA: 10 } }];
  const transactions = readTransactions([{ ...transfer, kind: 'transfer-in', costPerShare: 20 }]);
  same(accountReturn({ observations, transactions }), {
    afterCosts: null,
    days: [{ addsUp: false, price: null, return: null }],
  });
});

test('rounding allows one cent and one millionth of a share, plus floating point error', () => {
  function balanced(cash: number, quantity: number) {
    const observations = [first, { ...last, cash, shares: { ZQAA: quantity } }];
    return accountReturn({ observations, transactions: [] }).days[0]?.addsUp;
  }
  assert.equal(balanced(10.01, 5.000001), true);
  assert.equal(balanced(10.010000001, 5), false);
  assert.equal(balanced(10, 5.0000010001), false);
});

test('the order of the rows of one day, or a rounding error, decides whether two evenings add up', () => {
  const trade = (kind: 'buy' | 'sell', quantity: number, price: number) =>
    ({ account: 'one', currency: 'USD', date: '2030-01-02', symbol: 'ZQAA', kind, quantity, price }) as Transaction;
  const split = (account: string, ratio = 2): Transaction => {
    return { account, currency: 'USD', date: '2030-01-02', symbol: 'ZQAA', kind: 'split', ratio };
  };
  // The cash and the shares of both evenings. What is missing is always as much as may be.
  for (const [cash, shares, cashAfter, sharesAfter, ...rows] of [
    [100, 0, 0.01, 2, trade('buy', 1, 8.21), trade('buy', 1, 91.79)],
    [8_000_000, 0, 0.01, 200_000, trade('buy', 100_000, 20.0000006), trade('buy', 100_000, 59.9999994)],
    [10.01, 0, 0.01, 1, ...[0.33333337, 0.33333337, 0.33333326].map((part) => trade('buy', part, 10.01))],
    [0, 100, 100, 0.000001, trade('sell', 0.02, 1), trade('sell', 99.98, 1)],
    [50, 5, 40, 11, split('one'), trade('buy', 1, 10)],
    // Two splits of one account are the same two for the other, which lists only one of them.
    [0, 5, 0, 20, split('one'), split('one'), split('two')],
  ] as const) {
    const observations = [
      { day: '2030-01-01', holdings: 0, cash, shares: { ZQAA: shares } },
      { day: '2030-01-03', holdings: 0, cash: cashAfter, shares: { ZQAA: sharesAfter } },
    ];
    for (const transactions of [rows, rows.toReversed()]) {
      assert.equal(accountReturn({ observations, transactions }).days[0]?.addsUp, true, JSON.stringify(transactions));
    }
  }
});

test('a period needs two distinct evenings', () => {
  for (const observations of [[], [first]]) {
    const result = accountReturn({ observations, transactions: [] });
    same(result, { days: [], afterCosts: null, beforeCosts: null, moneyWeightedPerYear: null });
    assert.ok(result.reason);
  }
  assert.throws(() => accountReturn({ observations: [first, first], transactions: [] }), /day/);
});

test('a withdrawal can leave no starting value for the return', () => {
  const transactions = readTransactions([{ ...transfer, kind: 'withdrawal', amount: 110 }]);
  const result = accountReturn({ observations: [first, { ...last, cash: -100 }], transactions });
  same(result, { days: [{ addsUp: true, price: 0, return: null }], afterCosts: null });
  assert.match(result.reason ?? '', /zero/);
});

test('an unknown annual rate leaves the sale gain and returns intact', () => {
  const transactions = readTransactions([
    { ...transfer, kind: 'sell', price: 40, fees: 2 },
    { ...transfer, kind: 'interest', amount: 1 },
  ]);
  const observations = [first, { ...last, holdings: 0, cash: 209, shares: {} }];
  same(accountReturn({ observations, transactions }), {
    moneyWeightedPerYear: null,
    afterCosts: 0.9,
    beforeCosts: 211 / 110 - 1,
    gain: 99,
    costs: 2,
  });
});

test('combined cash adds a single dollar balance to the dollars alone', () => {
  const mixed = { ...first, cash: { USD: 3, SEK: 40 } };
  assert.deepEqual(together([mixed, first, mixed]).cash, { USD: 16, SEK: 80 });
});

test('offsetting cash errors must each be within one cent of their own currency', () => {
  function balanced(sek: number) {
    const observations = [first, { ...last, cash: { USD: 10 - sek * 0.1, SEK: sek } }];
    const ratesByDay = { SEK: { [last.day]: 0.1 } };
    return accountReturn({ observations, transactions: [], ratesByDay }).days[0]?.addsUp;
  }
  assert.equal(balanced(0.01), true);
  assert.equal(balanced(0.0101), false);
});

test('a later rate cannot value a deposit on an earlier day', () => {
  const transactions = readTransactions([{ ...transfer, kind: 'deposit', currency: 'EUR', amount: 25 }]);
  const observations = [first, { ...last, cash: { USD: 10, EUR: 25 } }];
  const ratesByDay = { EUR: { [last.day]: 1.2 } };
  const result = accountReturn({ observations, transactions, ratesByDay });
  same(result, { afterCosts: null, days: [{ addsUp: false, return: null, price: null }] });
  assert.equal(result.reason, `${last.day} missing exchange rate for ${transfer.date}`);
});

test('a deposit uses the last rate before its day and the close uses its own rate', () => {
  const transactions = readTransactions([{ ...transfer, kind: 'deposit', currency: 'EUR', amount: 25 }]);
  const observations = [first, { ...last, cash: { USD: 10, EUR: 25 } }];
  const ratesByDay = { EUR: { [last.day]: 1.2, [first.day]: 1.1 } };
  same(accountReturn({ observations, transactions, ratesByDay }), {
    days: [{ outsideMoney: 27.5, price: 2.5, addsUp: true }],
  });
});

test('outside money earns the annual rate from its own date between observations', () => {
  const observations = [
    { ...first, day: '2032-01-01', holdings: 131, cash: 100 },
    { ...first, cash: 0 },
  ];
  const transactions = readTransactions([
    { date: '2031-01-01', account: 'one', kind: 'deposit', amount: 100 },
    { date: first.day, account: 'one', kind: 'deposit', amount: 100 },
  ]);
  const before = structuredClone({ observations, transactions });
  same(accountReturn({ observations, transactions }), { moneyWeightedPerYear: 0.1, afterCosts: 0.155 });
  assert.deepEqual({ observations, transactions }, before);
});

test('known money from outside reads as unknown for another reason, or unknown money takes the wrong reason', () => {
  const moved = (kind: string, more: object = {}) => ({ ...transfer, kind, ...more });
  const reasons = (to: object, ...rows: object[]) => {
    const observations = [
      { ...first, cash: { USD: 10 } },
      { ...last, cash: { USD: 10 }, ...to },
    ];
    const result = accountReturn({ observations, transactions: readTransactions(rows) });
    const [day] = result.days;
    return [day?.outsideReason, day?.outsideMoney, day?.reason];
  };
  const sek = { currency: 'SEK', amount: 5 };
  const rate = `${transfer.date} missing exchange rate`;
  const value = `${transfer.date} shares transferred without market value`;
  const withdrawal = moved('withdrawal', { amount: 5 });

  // Another fault of the evening leaves known money known.
  assert.deepEqual(reasons({ cash: null }, withdrawal), [null, -5, `${last.day} cash unknown`]);
  assert.deepEqual(reasons({ shares: {} }, withdrawal), [null, -5, `${last.day} shares do not add up`]);
  assert.deepEqual(reasons({}, withdrawal), [null, -5, `${last.day} value does not add up`]);
  for (const kind of ['dividend', 'fee', 'interest', 'buy']) {
    const [outside, money, reason] = reasons({}, moved(kind, { ...sek, price: 1 }), withdrawal);
    assert.deepEqual([outside, money], [null, -5], kind);
    assert.match(String(reason), /missing exchange rate/, kind);
  }

  // Money or shares of unknown worth say so whatever else is wrong, on the day they moved.
  for (const to of [{}, { cash: null }, { shares: {} }]) {
    assert.equal(reasons(to, moved('deposit', sek))[0], rate);
    assert.equal(reasons(to, moved('withdrawal', sek))[0], rate);
    assert.equal(reasons(to, moved('transfer-in'))[0], value);
    assert.equal(reasons(to, moved('transfer-out'))[0], value);
    assert.equal(reasons(to, moved('transfer-out', { currency: 'SEK' }))[0], value);
    assert.equal(reasons(to, moved('transfer-in', { currency: 'SEK', marketValue: 5 }))[0], rate);
  }
  // The first of several, by day and not by the order given.
  assert.equal(reasons({}, { ...moved('transfer-in'), date: last.day }, moved('deposit', sek))[0], rate);
});
