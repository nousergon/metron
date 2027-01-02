/** What a page shows as a total, and the parts that must be this total. A number that isn't known is null. */
export type Sum = { name: string; total: number | null; parts: readonly (number | null)[] };

/** A difference of exactly half a cent is wrong, and subtracting can make it look smaller by less than this. */
const ARITHMETIC = 1e-9;

/** `right` if the parts are the total to less than half a cent. One number that isn't known leaves it `unknown`. */
export function adds({ total, parts }: Sum): 'right' | 'wrong' | 'unknown' {
  let rest = total;
  for (const part of parts) rest = rest === null || part === null ? null : rest - part;
  if (rest === null || !Number.isFinite(rest)) return 'unknown';
  return Math.abs(rest) < 0.005 - ARITHMETIC ? 'right' : 'wrong';
}
