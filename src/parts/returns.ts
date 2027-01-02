import { type Observation, together } from '../core/account-return.ts';
import { type Period, periods } from '../core/periods.ts';
import { overPeriod, type ResultsInput } from '../core/results.ts';
import { type Evenings, isDay } from './positions.ts';

type Evening = Partial<Observation> & Pick<Observation, 'cash'>;
export type History = Partial<Omit<ResultsInput, 'observations'>> & {
  accounts: Evenings<Evening>['accounts'];
  /** Only these can have an evening of unknown value. */
  recorded?: Evenings<Pick<Evening, 'day' | 'cash'> & { holdings?: number | null }>['accounts'];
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

const monthName = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });

/** What to call the month and the year of the newest evening, which can be before those of today. */
export function spanTitles(history: History, today: string) {
  const newest = Object.values(history.accounts)
    .flatMap((evenings) => evenings.map(({ day }) => day))
    .filter((day) => isDay(day))
    .sort()
    .at(-1);
  const older = (length: number) => newest?.slice(0, length) !== today.slice(0, length);
  return {
    month: newest && older(7) ? monthName.format(new Date(newest)) : 'This month',
    year: newest && older(4) ? newest.slice(0, 4) : 'This year',
  };
}

/** What the running spans brought to these accounts together. */
export function spans(history: History, accounts: ReadonlySet<string>, today: string) {
  const { ratesByDay } = history;
  const transactions = history.transactions?.filter((one) => accounts.has(one.account));
  const observations = combined(history, accounts, today);
  const days = observations.map(({ day }) => day);
  const { month, year, twelveMonths } = periods({ days, today });
  function result(period: Period | null) {
    return period && transactions
      ? overPeriod({ ...period, observations, transactions, ...(ratesByDay && { ratesByDay }) })
      : null;
  }
  return { month: result(month), year: result(year), twelveMonths: result(twelveMonths) };
}
