import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type RiskInput, risk } from '../src/risk/calculate.ts';
import { answers, same } from './same.ts';

type Case = {
  case: string;
  input: RiskInput;
  expected: unknown;
};

const data = answers('risk') as { cases: Case[] };

for (const one of data.cases) {
  test(`risk: ${one.case}`, () => {
    const result = risk(one.input);
    same(result, one.expected);
    if (one.case === 'weights-do-not-add-up') assert.deepEqual(result?.leftOut, ['ZQDD']);
  });
}

const market = [-0.01, 0, 0.01, 0];
const factors = { Market: market };
const weights = { AAA: 1 };

test('no holdings or cancelling weights leave nothing to scale', () => {
  assert.equal(risk({ holdings: {}, factors, weights }), null);
  assert.equal(risk({ holdings: { AAA: market, BBB: market }, factors, weights: { AAA: 1, BBB: -1 } }), null);
});

test('no movement gives zero risk and zero shares', () => {
  const flat = [0, 0, 0, 0];
  const result = risk({ holdings: { AAA: flat }, factors: { Market: flat, Style: flat }, weights });
  same(result, { volatility: 0, ownShare: 0, shares: { Market: 0, Style: 0 }, trackingError: 0 });
});

test('rounding the mean of constant returns cannot give the market a share', () => {
  const flat = [0.1, 0.1, 0.1];
  const result = risk({ holdings: { AAA: flat }, factors: { Market: flat }, weights });
  same(result, { volatility: 0, ownShare: 0, shares: { Market: 0 } });
});

test('duplicate factors still give the index zero tracking error', () => {
  const result = risk({ holdings: { AAA: market }, factors: { Market: market, Style: market }, weights });
  assert.ok(result && Number.isFinite(result.volatility));
  same(result.trackingError, 0);
});

test('the fit needs a day left over after fitting the factors and constant', () => {
  const row = [0, 0];
  assert.throws(() => risk({ holdings: { AAA: row }, factors: { Market: row }, weights }), /at least 3 days/i);
});

test('return rows of different lengths cannot be fitted together', () => {
  assert.throws(() => risk({ holdings: { AAA: [0, 0, 0] }, factors, weights }), /same length/);
});
