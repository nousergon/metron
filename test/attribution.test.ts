import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byHolding, bySector } from '../src/attribution/calculate.ts';
import { answers, same } from './same.ts';

type Case = {
  case: string;
  input: unknown;
  expected: unknown;
};

const data = answers('attribution') as { cases: Case[] };

for (const one of data.cases) {
  test(`attribution: ${one.case}`, () => {
    const result = one.case === 'by-holding' ? byHolding(one.input as never) : bySector(one.input as never);
    same(result, one.expected);
  });
}

test('the parts of all sectors add up to the difference', () => {
  const input = {
    holdings: [
      { symbol: 'AAA', value: 350, sector: 'Energy', return: 0.07 },
      { symbol: 'BBB', value: 150, sector: 'Utilities', return: -0.03 },
      { symbol: 'CCC', value: 500, sector: 'Technology', return: 0.11 },
      { symbol: 'DDD', value: 100, sector: 'Unknown', return: 0.2 },
    ],
    indexWeights: { Energy: 0.25, Utilities: 0.35, Technology: 0.4 },
    indexReturns: { Energy: 0.02, Utilities: 0.01, Technology: 0.06 },
  };
  const result = bySector(input);
  const parts = result.sectors.reduce((sum, one) => sum + one.allocation + one.selection + one.interaction, 0);
  assert.ok(Math.abs(parts - result.difference) < 1e-12);
});
