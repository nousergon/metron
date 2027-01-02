/** The portfolio's returns from one trading day to the next, for a program that compares them with those of a strategy. */
import { accountReturn } from './account-return.ts';
import type { tradingDays } from './trading-days.ts';

/**
 * `evenings` are those of all accounts together. Returns are after costs and without the money from outside. Two trading
 * days without a known return have no row, and `unknown` counts them from the first evening to the last trading day.
 */
export function dailyReturns(
  {
    evenings,
    ...input
  }: Omit<Parameters<typeof accountReturn>[0], 'observations'> & {
    evenings: Parameters<typeof accountReturn>[0]['observations'];
  },
  market: ReturnType<typeof tradingDays>,
) {
  const observations = evenings
    .filter(({ day }) => market.of(day) === day)
    .toSorted((a, b) => a.day.localeCompare(b.day));
  const { days } = accountReturn({ ...input, observations });
  const returns = days.flatMap(({ to: end, return: value }, i) => {
    const start = observations[i]?.day;
    // Over several trading days it is no daily return.
    if (start === undefined || market.between(start, end)?.length !== 1) return [];
    // Without a number, or with everything lost, the reader can't go on from there.
    if (value === null || !Number.isFinite(value) || value <= -1) return [];
    return [{ start, end, return: value, estimated: false as const }];
  });
  const [first] = observations;
  const pairs = first && market.last ? (market.between(first.day, market.last)?.length ?? 0) : 0;
  return { returns, unknown: pairs - returns.length };
}
