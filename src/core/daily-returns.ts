/** The portfolio's returns for the program that compares strategies. The names are its own, and it reads this form. */
import { accountReturn } from './account-return.ts';
import type { choose } from './choice.ts';

type Choice = Pick<ReturnType<typeof choose>, 'portfolio' | 'history'>;

/**
 * One row for each two evenings that follow each other, after costs and without the money from outside. Where the return
 * isn't known there is none, and the reader sees the gap in the days.
 */
export function dailyReturns({ portfolio: { observations }, history }: Choice) {
  const { transactions, ratesByDay, recorded } = history;
  const evenings = [...new Set(Object.values(recorded).flatMap((all) => all.map((one) => one.day)))];
  const { days } = accountReturn({ observations, transactions, ratesByDay });
  const returns = days.flatMap(({ to: end, return: value }, i) => {
    const start = observations[i]?.day;
    // An evening in between has an unknown value, or only some of the accounts have it.
    if (start === undefined || value === null || evenings.some((day) => start < day && day < end)) return [];
    return [{ start, end, return: value, estimated: false }];
  });
  return {
    list: { schema_version: 'metron_personal_returns.v1', returns },
    counts: { returns: returns.length, unknown: evenings.length - 1 - returns.length },
  };
}
