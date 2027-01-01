import { type Observation, together } from '../core/account-return.ts';
import { type Period, periods } from '../core/periods.ts';
import { overPeriod, type ResultsInput } from '../core/results.ts';
import { isDay } from './positions.ts';

export type History = Partial<Omit<ResultsInput, 'observations'>> & {
  accounts: Record<string, readonly (Partial<Observation> & Pick<Observation, 'cash'>)[]>;
};

function combined(history: History, accounts: ReadonlySet<string>, today: string) {
  const grouped = new Map<string, Observation[]>();
  for (const account of accounts) {
    const seen = new Set<string>();
    const evenings = Object.hasOwn(history.accounts, account) ? history.accounts[account] : undefined;
    if (!evenings?.length) return [];
    for (const one of evenings) {
      const { day, holdings, shares, cash } = one;
      if (
        !isDay(day) ||
        day > today ||
        seen.has(day) ||
        holdings === undefined ||
        !Number.isFinite(holdings) ||
        !shares ||
        !Object.values(shares).every(Number.isFinite) ||
        (cash !== null && !Number.isFinite(cash))
      ) {
        return [];
      }
      seen.add(day);
      const group = grouped.get(day) ?? [];
      group.push({ ...one, day, holdings, shares });
      grouped.set(day, group);
    }
  }
  const groups = [...grouped.values()];
  return groups.every((group) => group.length === accounts.size) ? groups.map((group) => together(group)) : [];
}

export const incompleteHistory = 'Incomplete account history.';

/** What the running spans brought to these accounts together. */
export function spans(history: History, accounts: ReadonlySet<string>, today: string) {
  const { ratesByDay } = history;
  const transactions = history.transactions?.filter((one) => accounts.has(one.account));
  const observations = combined(history, accounts, today);
  const { month, year, twelveMonths } = periods({ days: observations.map(({ day }) => day), today });
  function result(period: Period | null) {
    return period && transactions
      ? overPeriod({ ...period, observations, transactions, ...(ratesByDay && { ratesByDay }) })
      : null;
  }
  return { month: result(month), year: result(year), twelveMonths: result(twelveMonths) };
}
