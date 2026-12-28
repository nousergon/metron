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

test('returns: a late first deposit after an empty start gives no false huge rate', () => {
  const points = [
    { day: '2030-01-01', value: 0, flow: 0 },
    { day: '2030-07-20', value: 500, flow: 500 },
    { day: '2031-07-20', value: 50, flow: 0 },
  ];
  // A tenth is left after one year, and the period is 565 days long.
  const expected = { moneyWeighted: 0.1 ** (565 / 365) - 1, moneyWeightedPerYear: -0.9 };
  same(returns(points), expected, LOOSER);
});

test('returns: a deposit that cancels the closing value gives no invented money-weighted return', () => {
  const points = [
    { day: '2030-01-01', value: 0, flow: 0 },
    { day: '2031-01-01', value: 500, flow: 500 },
  ];
  same(returns(points), { moneyWeighted: null, moneyWeightedPerYear: null, gain: 0 });
});

test('returns: a money-weighted return out of range over a long period is null, not Infinity', () => {
  const points = [
    { day: '2000-01-01', value: 0, flow: 0 },
    { day: '2030-01-01', value: 100, flow: 100 },
    { day: '2030-01-02', value: 110, flow: 0 },
  ];
  same(returns(points), { moneyWeighted: null, moneyWeightedPerYear: null });
});
