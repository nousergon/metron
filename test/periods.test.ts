import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type PeriodsInput, periods } from '../src/core/periods.ts';
import { answers, same } from './same.ts';

type Case = {
  case: string;
  input: PeriodsInput;
  expected: unknown;
};

const file = answers('periods') as { cases: Case[] };

for (const one of file.cases) {
  test(one.case, () => {
    const before = JSON.stringify(one.input);
    const result = periods(one.input);
    assert.equal(JSON.stringify(one.input), before);
    same(result, one.expected);
  });
}

test('without trading days there is no today', () => {
  const result = periods({ days: ['2031-03-06', '2031-03-07'], today: '2031-03-10' });
  assert.equal('today' in result, false);
});
