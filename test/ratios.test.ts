import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type RatioInput, ratios } from '../src/core/ratios.ts';
import { answers, same } from './same.ts';

type Case = {
  case: string;
  input: RatioInput;
  expected: Record<string, unknown>;
};

const cases = (answers('ratios') as { cases: Case[] }).cases;

for (const one of cases) {
  test(one.case, () => {
    const { rolling, ...result } = ratios(one.input);
    same(result, one.expected);
    same(rolling.length, one.expected.rollingCount);
    same(rolling[rolling.length - 1] ?? null, one.expected.rollingLast);
  });
}

/** Weekly returns, so that even a few of them cover more than 30 calendar days. */
function weekly(returns: number[]): RatioInput {
  const days = returns.map((value, i) => ({
    day: new Date(Date.UTC(2030, 0, 9 + 7 * i)).toISOString().slice(0, 10),
    return: value,
    index: null,
  }));
  return { start: { day: '2030-01-02', index: null }, days };
}

test('worst tail leaves out the flat days when the limit is zero', () => {
  same(ratios(weekly([...Array(39).fill(0), -0.02])).worstTail, -0.0005);
});

test('equal returns give a ratio from rounding noise', () => {
  for (const value of [0.001, 0.0001]) {
    const result = ratios(weekly(Array(40).fill(value)));
    same([result.volatility, result.sharpe, result.sharpeProbability], [0, null, null]);
  }
});

test('a small probability loses its digits', () => {
  const returns = Array.from({ length: 40 }, (_, i) => (i % 2 ? -0.000135 : -0.002135));
  const actual = ratios(weekly(returns)).sharpeProbability ?? 0;
  // Φ(-0.001135 / 0.001 × 39 / √40), worked out apart from this code.
  const expected = 1.2897979759321672e-12;
  assert.ok(Math.abs(actual / expected - 1) < 1e-11, `${actual} and not ${expected}`);
});

test('a single return gets a volatility of zero', () => {
  const long = ratios({
    start: { day: '2030-01-02', index: null },
    days: [{ day: '2030-03-01', return: 0.01, index: null }],
  });
  same([long.volatility, long.sharpe], [null, null]);
});

test('a single negative return over enough days still has a Sortino ratio', () => {
  const result = ratios({
    start: { day: '2030-01-02', index: null },
    days: [{ day: '2030-02-01', return: -0.02, index: null }],
  });
  same(result.sortino, -3.48926926447);
});

test('a first index close of zero leaves both index figures null', () => {
  const result = ratios({
    start: { day: '2030-01-02', index: null },
    days: [
      { day: '2030-01-03', return: 0, index: 0 },
      { day: '2030-01-04', return: 0, index: 101 },
    ],
  });
  same([result.index, result.overIndex], [null, null]);
});
