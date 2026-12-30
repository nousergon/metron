import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountReturn } from '../src/core/account-return.ts';
import { dayReturn } from '../src/core/growth.ts';
import { lots } from '../src/core/lots.ts';
import { readTransactions } from '../src/core/transactions.ts';
import { sample, sampleAt } from '../src/data/sample.ts';
import { same } from './same.ts';

const { accounts, transactions, ratesByDay, taxTypes, indexHistory, members, holdings } = sample.portfolio;

test('the same seed reproduces the whole sample', () => {
  assert.deepEqual(sampleAt('open', 7), sampleAt('open', 7));
});

test('only the early arrival of shares without a transaction fails to reconcile', () => {
  const failures = [];
  for (const [account, observations] of Object.entries(accounts)) {
    const entries = transactions.filter((one) => one.account === account);
    // accountReturn starts after the first evening, which already includes the exchange and purchase.
    const first = observations[0];
    assert.ok(first);
    const opening = lots(entries.filter((one) => one.date <= first.day));
    assert.deepEqual(first.cash, { USD: opening.cash[account], ...opening.otherCash[account] });
    assert.deepEqual(first.shares, Object.fromEntries(opening.open.map((lot) => [lot.symbol, lot.quantity])));
    const { days, reason } = accountReturn({ observations, transactions: entries, ratesByDay });
    assert.equal(days.length, observations.length - 1);
    for (const day of days) {
      if (!day.addsUp) failures.push({ account, day: day.to, reason });
    }
  }
  assert.deepEqual(failures, [{ account: 'ZQ1', day: '2028-01-05', reason: '2028-01-05 shares do not add up' }]);
  assert.ok(!transactions.some((one) => one.date === '2028-01-05'));
  assert.equal(accounts.ZQ1?.find((one) => one.day === '2028-01-04')?.shares.ZQB, 1);
  assert.equal(accounts.ZQ1?.find((one) => one.day === '2028-01-05')?.shares.ZQB, 2);
});

test('the third account is tax free and receives a dividend and one withdrawal', () => {
  assert.equal(Object.keys(accounts).length, 3);
  assert.equal(taxTypes.ZQ3, 'free');
  const entries = transactions.filter((one) => one.account === 'ZQ3');
  assert.ok(entries.some((one) => one.kind === 'dividend'));
  assert.equal(entries.filter((one) => one.kind === 'withdrawal').length, 1);
});

test('one exchange funds one SEK purchase and leaves SEK cash with a rate every day', () => {
  const exchanges = transactions.filter((one) => one.kind === 'exchange');
  const buys = transactions.filter((one) => one.kind === 'buy' && one.currency === 'SEK');
  assert.equal(exchanges.length, 1);
  assert.equal(buys.length, 1);
  const [exchange] = exchanges;
  assert.ok(exchange && exchange.toCurrency === 'SEK' && buys[0]?.account === exchange.account);
  const evenings = accounts[exchange.account];
  assert.ok(evenings);
  for (const { day, cash } of evenings) {
    assert.ok((ratesByDay.SEK[day] ?? 0) > 0);
    if (day >= exchange.date) assert.ok((cash.SEK ?? 0) > 0);
  }
});

test('FIFO sales include long and short gains and a loss across two years, and transferred shares lack cost', () => {
  const { closed, open, incomplete } = lots(readTransactions(transactions));
  assert.deepEqual(incomplete, []);
  assert.equal(new Set(closed.map((lot) => lot.closed.slice(0, 4))).size, 2);
  for (const term of ['long', 'short']) {
    assert.ok(closed.some((lot) => lot.term === term && lot.gain !== null && lot.gain > 0));
  }
  assert.ok(closed.some((lot) => lot.gain !== null && lot.gain < 0));
  assert.ok(open.some((lot) => lot.cost === null));
});

test('the index covers each weekday, pays four dividends per year and ends with held and unheld members', () => {
  const days = accounts.ZQ1?.map(({ day }) => day).filter((day) => ![0, 6].includes(new Date(day).getUTCDay()));
  assert.deepEqual(
    indexHistory.map(({ day }) => day),
    days,
  );
  assert.ok(indexHistory.every(({ close }) => close > 0));
  for (const year of ['2028', '2029']) {
    assert.equal(indexHistory.filter(({ day, dividend }) => day.startsWith(year) && dividend).length, 4);
  }
  assert.equal(members.day, indexHistory.at(-1)?.day);
  const held = new Set(holdings.map((one) => one.symbol));
  assert.ok(members.rows.some(({ symbol }) => held.has(symbol)));
  assert.ok(members.rows.some(({ symbol }) => !held.has(symbol)));
  same(
    members.rows.reduce((sum, row) => sum + row.weight * row.return, 0),
    dayReturn(indexHistory, indexHistory.length - 1, true),
  );
});

test('invented symbols and dates stay in range and every account stays within the dollar limit', () => {
  for (const { symbol } of [...holdings, ...members.rows]) assert.ok(symbol.startsWith('ZQ'));
  for (const evenings of Object.values(accounts)) {
    assert.equal(evenings.length, 731);
    for (const { day, cash, holdings } of evenings) {
      assert.ok(day >= '2028-01-01');
      const rate = ratesByDay.SEK[day];
      assert.ok(rate && cash.USD !== undefined);
      assert.ok(holdings + cash.USD + (cash.SEK ?? 0) * rate <= 50_000);
    }
  }
});
