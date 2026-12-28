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
