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

test('yearly-rate: a day whose payments cancel up to rounding is no payment', () => {
  const flows = [
    { day: '2048-01-01', amount: -0.1 },
    { day: '2048-01-01', amount: -0.2 },
    { day: '2048-01-01', amount: 0.3 },
    { day: '2058-01-01', amount: 1000 },
  ];
  same(yearlyRate(flows), { perYear: null }, { perYear: 1e-6 });
});

test('yearly-rate: a day that sums to exactly the cutoff is still a payment', () => {
  const flows = [
    { day: '2030-01-01', amount: -15_000_000_000 },
    { day: '2030-01-01', amount: 14_999_999_985 },
    { day: '2031-01-01', amount: 16.5 },
  ];
  same(yearlyRate(flows), { perYear: 0.1 }, { perYear: 1e-6 });
});

test('yearly-rate: a rate outside the allowed range is null', () => {
  for (const amount of [151, 0.00005]) {
    const flows = [
      { day: '2030-01-01', amount: -1 },
      { day: '2031-01-01', amount },
    ];
    same(yearlyRate(flows), { perYear: null }, { perYear: 1e-6 });
  }
});

test('yearly-rate: small amounts still give the same rate', () => {
  const flows = [
    { day: '2030-01-01', amount: -0.001 },
    { day: '2030-04-01', amount: -0.0005 },
    { day: '2030-09-15', amount: 0.0002 },
    { day: '2032-01-01', amount: 0.0017 },
  ];
  same(yearlyRate(flows), { perYear: 0.14277401068 }, { perYear: 1e-6 });
});

test('yearly-rate: a sum that is only small beside large payments does not make the upper bound a rate', () => {
  const flows = [
    { day: '2054-01-02', amount: -1 },
    { day: '2058-01-01', amount: -1_000_000 },
    { day: '2059-01-01', amount: 500_000 },
  ];
  same(yearlyRate(flows), { perYear: -0.50000003125 }, { perYear: 1e-6 });
});

test('yearly-rate: two rates between bounds of the same sign are not missed', () => {
  const flows = [
    { day: '2030-01-01', amount: -99 },
    { day: '2031-01-01', amount: 220 },
    { day: '2032-01-01', amount: -121 },
  ];
  // Both 0 and 2/9 fit; 0 is nearer to the start of the search.
  same(yearlyRate(flows), { perYear: 0 }, { perYear: 1e-6 });
});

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
    { day: '2028-01-01', value: 0, flow: 0 },
    { day: '2058-01-01', value: 100, flow: 100 },
    { day: '2058-01-02', value: 110, flow: 0 },
  ];
  same(returns(points), { moneyWeighted: null, moneyWeightedPerYear: null });
});

test('yearly-rate: very many changes of sign give null, not a full call stack', () => {
  const flows = Array.from({ length: 800 }, (_, index) => ({
    day: new Date(Date.UTC(2030, 0, 1 + index)).toISOString().slice(0, 10),
    amount: index % 2 === 0 ? -2 : 1,
  }));
  same(yearlyRate(flows), { perYear: null });
});

test('yearly-rate: a huge payment beside a small one gives null, not a full call stack', () => {
  const flows = [
    { day: '2030-01-01', amount: -1 },
    { day: '2035-01-01', amount: 1e308 },
  ];
  same(yearlyRate(flows), { perYear: null });
});

test('yearly-rate: a sum that is small only beside large terms does not end the halving early', () => {
  const flows = [
    { day: '2029-01-01', amount: -100 },
    { day: '2030-01-01', amount: 12.5 },
    { day: '2048-12-27', amount: -100 },
    { day: '2049-12-27', amount: 12.5 },
  ];
  same(yearlyRate(flows), { perYear: -0.875 }, { perYear: 1e-6 });
});

test('returns: a period return that rounds to -1 keeps its yearly figure', () => {
  const points = Array.from({ length: 21 }, (_, index) => ({
    day: `${2029 + index}-01-01`,
    value: 100,
    flow: index === 0 ? 0 : 90,
  }));
  same(returns(points), { timeWeighted: -1, timeWeightedPerYear: -0.89984227 }, { timeWeightedPerYear: 1e-6 });
});
