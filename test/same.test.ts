import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { answers, same } from './same.ts';

test('a wrong number passes, or rounding fails', () => {
  same(0.1 + 0.2, 0.3);
  same(1e-10, 0);
  same(1e12 + 100, 1e12);
  assert.throws(() => same(1.00000001, 1), /the result is 1.00000001 and not 1/);
  assert.throws(() => same(1e12 + 10_000, 1e12));
  assert.throws(() => same(Number.NaN, 0));
  assert.throws(() => same(Number.POSITIVE_INFINITY, 1));
  assert.throws(() => same('1', 1));
});

test('an unknown value passes for zero or for a missing one', () => {
  same({ rate: null }, { rate: null });
  assert.throws(() => same({ rate: 0 }, { rate: null }), /rate is 0 and not null/);
  assert.throws(() => same({ rate: null }, { rate: 0 }));
  assert.throws(() => same({}, { rate: null }), /rate is undefined and not null/);
});

test('a list that is short, long or in another order passes', () => {
  same([1, 2], [1, 2]);
  assert.throws(() => same([1], [1, 2]));
  assert.throws(() => same([1, 2, 3], [1, 2]));
  assert.throws(() => same([2, 1], [1, 2]), /\[0\] is 2 and not 1/);
  assert.throws(() => same({ 0: 1 }, [1]));
  assert.throws(() => same([1], { 0: 1 }));
});

test('a result fails for a field that its answer does not name', () => {
  same({ total: 1, extra: 2 }, { total: 1 });
});

test('a failure does not say where', () => {
  const answer = { sectors: [{ total: 1 }, { total: 2 }] };
  assert.throws(
    () => same({ sectors: [{ total: 1 }, { total: 3 }] }, answer),
    /^Error: sectors\[1\]\.total is 3 and not 2$/,
  );
});

test('a looser field makes the others looser too', () => {
  const looser = { yearly: 0.01 };
  same({ yearly: 100.5, total: 1 }, { yearly: 100, total: 1 }, looser);
  assert.throws(() => same({ yearly: 102 }, { yearly: 100 }, looser));
  assert.throws(() => same({ yearly: 100, total: 1.005 }, { yearly: 100, total: 1 }, looser), /total/);
});

test('an answer is read from another file than the one named', () => {
  const folder = mkdtempSync(join(tmpdir(), 'answers-'));
  try {
    writeFileSync(join(folder, 'lots.json'), '{ "cost": 12.5 }');
    assert.deepEqual(answers('lots', pathToFileURL(`${folder}/`)), { cost: 12.5 });
  } finally {
    rmSync(folder, { recursive: true });
  }
});
