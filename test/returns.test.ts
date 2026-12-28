import { test } from 'node:test';
import { type Flow, type Point, returns, yearlyRate } from '../src/core/returns.ts';
import { answers, same } from './same.ts';

interface ReturnCase {
  case: string;
  input: { points: Point[] };
  expected: unknown;
}

interface RateCase {
  case: string;
  input: { flows: Flow[] };
  expected: unknown;
}

const LOOSER = { moneyWeighted: 1e-6, moneyWeightedPerYear: 1e-6 };

for (const one of (answers('returns') as { cases: ReturnCase[] }).cases) {
  test(`returns: ${one.case}`, () => {
    same(returns(one.input.points), one.expected, LOOSER);
  });
}

for (const one of (answers('yearly-rate') as { cases: RateCase[] }).cases) {
  test(`yearly-rate: ${one.case}`, () => {
    same(yearlyRate(one.input.flows), one.expected, { perYear: 1e-6 });
  });
}

test('returns: fewer than two points give null for every return', () => {
  for (const points of [[], [{ day: '2030-01-02', value: 1000, flow: 0 }]]) {
    same(returns(points), {
      daily: [],
      timeWeighted: null,
      timeWeightedPerYear: null,
      moneyWeighted: null,
      moneyWeightedPerYear: null,
      netFlow: 0,
      gain: 0,
    });
  }
});
