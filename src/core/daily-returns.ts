/** The portfolio's returns for the program that compares strategies. The names are its own, and it reads this form. */
import { accountReturn } from './account-return.ts';
import type { choose } from './choice.ts';

type Choice = Pick<ReturnType<typeof choose>, 'portfolio' | 'history'>;

/**
 * One row for each two evenings that follow each other, after costs and without the money from outside. Where the return
 * isn't known there is none, and the reader sees the gap in the days.
 */
export function dailyReturns({ portfolio: { observations }, history }: Choice, tradingDays: readonly string[]) {
  const { transactions, ratesByDay, recorded } = history;
  const evenings = Object.values(recorded).flatMap((all) => all.map((one) => one.day));
  const [first = '', last = ''] = [evenings.sort()[0], evenings.at(-1)];
  // A day of trading that no account has an evening of is missing too.
  const expected = new Set([...evenings, ...tradingDays.filter((day) => first < day && day < last)]);
  const { days } = accountReturn({ observations, transactions, ratesByDay });
  const returns = days.flatMap(({ to: end, return: value }, i) => {
    const start = observations[i]?.day;
    // An evening in between has an unknown value, or some or all of the accounts lack it.
    if (start === undefined || value === null || [...expected].some((day) => start < day && day < end)) return [];
    // The reader refuses a whole list with a loss of everything or more, which a fee on the last money can make.
    if (!Number.isFinite(value) || value <= -1) return [];
    return [{ start, end, return: value, estimated: false }];
  });
  return {
    list: { schema_version: 'metron_personal_returns.v1', returns },
    counts: { returns: returns.length, unknown: expected.size - 1 - returns.length },
  };
}
