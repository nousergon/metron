import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, type NamedFigure } from '../src/core/compare.ts';
import { answers, same } from './same.ts';

type Case = {
  case: string;
  input: { other: NamedFigure[]; ours: NamedFigure[] };
  expected: { error?: string };
};

const file = answers('comparison') as { cases: Case[] };

for (const { case: name, input, expected } of file.cases) {
  test(`comparison: ${name}`, () => {
    if (expected.error) {
      assert.throws(() => compare(input.other, input.ours), /no figures/);
      assert.throws(() => compare(input.ours, input.other), /no figures/);
    } else {
      same(compare(input.other, input.ours), expected);
    }
  });
}

function one(name: string, value: number | null, more: Partial<NamedFigure> = {}): NamedFigure {
  return { portfolio: 'p', account: 'one', name, subject: null, value, ...more };
}

test('a name is held to the limit of another kind, or a difference of exactly the limit counts', () => {
  const kinds = {
    shares: { names: ['shares'], limit: 1e-9 },
    money: {
      names: ['price', 'value', 'cost', 'gain', 'cash', 'change.day', 'gain.year', 'income.total', 'tax.short-term'],
      limit: 0.01,
    },
    return: { names: ['return.month', 'attribution.own'], limit: 1e-6 },
    ratio: { names: ['volatility', 'cash-share', 'changes', 'share-count'], limit: 1e-6 },
  };
  for (const [kind, { names, limit }] of Object.entries(kinds)) {
    for (const name of names) {
      assert.equal(compare([one(name, 0.3)], [one(name, 0.3 + limit)]).same, 1, name);
      const [difference] = compare([one(name, 0.3)], [one(name, 0.3 + 4 * limit)]).differences;
      assert.equal(difference?.kind, kind, name);
    }
  }
  assert.equal(compare([one('beta', -200)], [one('beta', -200.0002)]).same, 1);
  assert.equal(compare([one('beta', -200)], [one('beta', -200.0003)]).same, 0);
  assert.equal(compare([one('return.month', 200)], [one('return.month', 200.0001)]).same, 0);
});

test('a broken number on both sides passes as the same', () => {
  assert.equal(compare([one('cash', Number.NaN)], [one('cash', Number.NaN)]).same, 0);
});

test('a figure given twice hides one of its values, or an error repeats a private name', () => {
  const twice = [one('cash', 5), one('cash', 6)];
  const message = { message: 'A list has the same figure twice' };
  assert.throws(() => compare(twice, [one('cash', 5)]), message);
  assert.throws(() => compare([one('cash', 5)], twice), message);
});

test('the figures of one portfolio are compared with those of another', () => {
  assert.throws(() => compare([one('cash', 5)], [one('cash', 5, { portfolio: 'q' })]), /more than one portfolio/);
});

test('the order of the results follows the lists given', () => {
  const list = [
    one('value', 1, { account: 'two' }),
    one('value', 1, { subject: 'ZQB' }),
    one('value', 1, { subject: 'ZQA' }),
    one('value', 1),
    one('cash', 1),
  ];
  const sorted = list.toReversed().map(({ account, name, subject }) => ({ account, name, subject }));
  const different = list.map((figure) => ({ ...figure, value: 2 }));
  same(compare(list, different).differences, sorted);
  const extra = one('zq', 1, { account: 'zq' });
  assert.deepEqual(compare([...list, extra], [extra]).onlyOther, sorted);
  assert.deepEqual(compare([extra], [...list, extra]).onlyOurs, sorted);
});
