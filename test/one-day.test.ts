import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type OneDayInput, oneDay } from '../src/attribution/one-day.ts';
import { answers, same } from './same.ts';

type Case = { case: string; input: OneDayInput; expected: unknown };
const data = answers('one-day') as { cases: Case[] };

for (const one of data.cases) {
  test(`one day: ${one.case}`, () => {
    const before = structuredClone(one.input);
    same(oneDay(one.input), one.expected);
    assert.deepEqual(one.input, before);
  });
}

const input = {
  total: 100,
  holdings: [],
  members: [{ symbol: 'ZQAA', weight: 1, return: 0 }],
  accountReturn: 0,
  indexReturn: 0,
};

test('a rest at the limit keeps the list but even a little beyond it hides the list', () => {
  for (const sign of [-1, 1]) {
    const at = oneDay({ ...input, accountReturn: sign * 0.0005 });
    assert.equal(at.addsUp, true);
    same(at.names, [{ symbol: 'ZQAA', held: 'not held' }]);
    const beyond = oneDay({ ...input, accountReturn: sign * 0.00050000001 });
    assert.equal(beyond.addsUp, false);
    assert.deepEqual(beyond.names, []);
  }
});

test('positions across accounts share one weight and keep a known return', () => {
  const result = oneDay({
    ...input,
    holdings: [
      { symbol: 'ZQAA', value: 10 },
      { symbol: 'ZQBB', value: 20, return: 0.02 },
      { symbol: 'ZQAA', value: 20 },
      { symbol: 'ZQBB', value: 30, return: null },
    ],
    members: [
      { symbol: 'ZQAA', weight: 0.3, return: 0.01 },
      { symbol: 'ZQCC', weight: 0.7, return: 0 },
    ],
    accountReturn: 0.013,
    indexReturn: 0.003,
  });
  same(result, {
    rest: 0,
    withoutReturn: [],
    names: [
      { symbol: 'ZQBB', ourWeight: 0.5, return: 0.02, difference: 0.01 },
      { symbol: 'ZQAA', ourWeight: 0.3, held: 'same' },
      { symbol: 'ZQCC', held: 'not held' },
    ],
  });
});

test('duplicate index members cannot overwrite each other', () => {
  assert.throws(() => oneDay({ ...input, members: [...input.members, ...input.members] }), /Duplicate index member/);
});

test('the index return takes precedence for each member even when missing', () => {
  const result = oneDay({
    ...input,
    holdings: [
      { symbol: 'ZQAA', value: 10, return: 0.5 },
      { symbol: 'ZQBB', value: 30, return: 0.5 },
      { symbol: 'ZQCC', value: 20, return: 0.5 },
    ],
    members: [
      { symbol: 'ZQAA', weight: 0.2, return: 0.01 },
      { symbol: 'ZQBB', weight: 0.3, return: 0.02 },
      { symbol: 'ZQCC', weight: 0.5, return: null },
    ],
    indexReturn: 0.001,
  });
  same(result, {
    withoutReturn: ['ZQCC'],
    names: [
      { symbol: 'ZQAA', held: 'less', return: 0.01 },
      { symbol: 'ZQBB', held: 'same', return: 0.02 },
    ],
  });
});

test('all members explain the difference even when only the largest 15 are shown', () => {
  const members = Array.from({ length: 16 }, (_, i) => ({ symbol: `ZQ${i}`, weight: 1 / 16, return: (i + 1) / 100 }));
  const result = oneDay({ ...input, members, indexReturn: 0.085 });
  same(result.rest, 0);
  assert.deepEqual(
    result.names.map((one) => one.symbol),
    members
      .slice(1)
      .reverse()
      .map((one) => one.symbol),
  );
});

test('an empty index or a nonpositive account cannot give weights', () => {
  assert.throws(() => oneDay({ ...input, members: [] }), /members/);
  for (const total of [0, -1]) assert.throws(() => oneDay({ ...input, total }), /total/);
});
