/** What a page shows as a total, and the parts that must be this total. A number that isn't known is null. */
export type Sum = { name: string; total: number | null; parts: readonly (number | null)[] };

/**
 * `right` if the parts are the total but for what binary numbers lose, `wrong` from about half a cent on. Nothing is lost
 * near that line: a sum of a large portfolio is off by far less, and a fault by a cent or more. One number that isn't
 * known leaves the sum `unknown`.
 */
export function adds({ total, parts }: Sum): 'right' | 'wrong' | 'unknown' {
  let rest = total;
  for (const part of parts) rest = rest === null || part === null ? null : rest - part;
  if (rest === null || !Number.isFinite(rest)) return 'unknown';
  return Math.abs(rest) < 0.005 ? 'right' : 'wrong';
}
