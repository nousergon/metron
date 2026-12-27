/** Compares a result with the right one from `test/answers`. */
import { readFileSync } from 'node:fs';

/** Numbers may differ by this much, or by this part of the larger one. */
const ALLOWED = 1e-9;

/**
 * Throws, and says where, if `actual` lacks something of `expected`. A field that `expected` doesn't name is ignored.
 * `looser` allows a field a larger part, by its name.
 */
export function same(actual: unknown, expected: unknown, looser: Record<string, number> = {}): void {
  compare(actual, expected, '', ALLOWED, looser);
}

function compare(actual: unknown, expected: unknown, at: string, part: number, looser: Record<string, number>): void {
  if (Object.is(actual, expected)) return;
  if (typeof actual === 'number' && typeof expected === 'number' && Number.isFinite(actual - expected)) {
    const larger = Math.max(Math.abs(actual), Math.abs(expected));
    if (Math.abs(actual - expected) <= Math.max(ALLOWED, part * larger)) return;
  } else if (Array.isArray(expected)) {
    if (Array.isArray(actual) && actual.length === expected.length) {
      expected.forEach((one, index) => {
        compare(actual[index], one, `${at}[${index}]`, part, looser);
      });
      return;
    }
  } else if (typeof expected === 'object' && expected !== null) {
    if (typeof actual === 'object' && actual !== null && !Array.isArray(actual)) {
      for (const [name, one] of Object.entries(expected)) {
        const inside = at ? `${at}.${name}` : name;
        compare((actual as Record<string, unknown>)[name], one, inside, looser[name] ?? part, looser);
      }
      return;
    }
  }
  throw new Error(`${at || 'the result'} is ${JSON.stringify(actual)} and not ${JSON.stringify(expected)}`);
}

/** The cases in `test/answers/{name}.json`. */
export function answers(name: string, folder: URL = new URL('answers/', import.meta.url)): unknown {
  return JSON.parse(readFileSync(new URL(`${name}.json`, folder), 'utf8'));
}
