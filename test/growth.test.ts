import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountLine, indexLine } from '../src/core/growth.ts';
import { answers, same } from './same.ts';

type Case = {
  case: string;
  input: { start?: string; days: unknown };
  expected: unknown;
};

const file = answers('growth') as { cases: Case[] };
for (const one of file.cases) {
  test(`growth: ${one.case}`, () => {
    const input = structuredClone(one.input);
    const before = structuredClone(input);
    const result =
      one.case === 'account'
        ? accountLine(input as Parameters<typeof accountLine>[0])
        : indexLine(input as Parameters<typeof indexLine>[0]);
    same(result, one.expected);
    assert.deepEqual(input, before);
  });
}

const row = { day: '2030-01-02', close: 400, dividend: null, split: null, spin_off: null };

test('growth: an empty list of days gives an empty line', () => {
  same(accountLine({ start: '2030-01-02', days: [] }), { line: [] });
  same(indexLine({ index: [row], days: [] }), { line: [] });
});

test('growth: one index day gives one point at 100', () => {
  same(indexLine({ index: [row], days: [row.day] }), { line: [{ day: row.day, value: 100 }] });
});

test('growth: a null account return is refused', () => {
  assert.throws(() => accountLine({ start: '2030-01-02', days: [{ day: '2030-01-03', return: null }] }), /return/);
});

test('growth: a null index return is refused', () => {
  const index = [row, { ...row, day: '2030-01-03', close: 404, split: 0 }];
  assert.throws(() => indexLine({ index, days: [row.day, '2030-01-03'] }), /return/);
});

test('growth: a close of zero or less is a day without a close', () => {
  const index = [
    { ...row, close: 0 },
    { ...row, day: '2030-01-03', close: 400 },
    { ...row, day: '2030-01-04', close: 0 },
    { ...row, day: '2030-01-07', close: 404 },
  ];
  same(indexLine({ index, days: ['2030-01-02', '2030-01-03', '2030-01-04', '2030-01-07'] }), {
    line: [
      { day: '2030-01-02', value: null },
      { day: '2030-01-03', value: 100 },
      { day: '2030-01-04', value: 100 },
      { day: '2030-01-07', value: 101 },
    ],
  });
});
