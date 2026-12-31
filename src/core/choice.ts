import type { sample } from '../data/sample.ts';
import { rateOn, together } from './account-return.ts';
import { cashInDollars } from './evening.ts';

type Portfolio = typeof sample.portfolio;
export type AccountRestriction = 'taxable';

export function choose(portfolio: Portfolio, accounts: readonly string[], restriction?: AccountRestriction) {
  const { ratesByDay } = portfolio;
  const taxTypes: Record<string, string> = portfolio.taxTypes;
  const names = Object.keys(taxTypes);
  const known = ({ account }: { account: string }) => Object.hasOwn(taxTypes, account);
  if (
    !names.length ||
    names.some((name) => !portfolio.accounts[name]?.length || !taxTypes[name]) ||
    Object.keys(portfolio.accounts).length !== names.length ||
    !portfolio.holdings.every(known) ||
    !portfolio.transactions.every(known)
  ) {
    throw new Error('Incomplete account data');
  }
  const requested = names.filter((name) => accounts.includes(name));
  const available = names.filter((name) => !restriction || taxTypes[name] === restriction);
  const selected = requested.filter((name) => available.includes(name));
  const chosen = selected.length ? selected : available;
  const included = ({ account }: { account: string }) => chosen.includes(account);

  const histories = chosen.map((name) => {
    const evenings = portfolio.accounts[name]?.toSorted((a, b) => a.day.localeCompare(b.day));
    const first = evenings?.[0];
    if (!first) throw new Error('Missing account history');
    return { name, evenings, start: first.day };
  });
  const start = histories
    .map((one) => one.start)
    .sort()
    .at(-1);
  const aligned = histories.map(({ name, evenings }) => ({
    name,
    evenings: evenings.filter(({ day }) => !start || day >= start),
  }));
  const days = aligned[0]?.evenings ?? [];
  if (aligned.some(({ evenings }) => !evenings.length || evenings.length !== days.length)) {
    throw new Error('Incomplete account history');
  }
  const observations = days.map(({ day }, i) =>
    together(
      aligned.map(({ evenings }) => {
        const one = evenings[i];
        if (!one || one.day !== day || evenings[i - 1]?.day === day) throw new Error('Invalid account history');
        return one;
      }),
    ),
  );

  function dollars(day: string, cash: Record<string, number>) {
    const today = Object.fromEntries(
      Object.keys(cash).map((currency) => [currency, rateOn(ratesByDay, currency, day)]),
    );
    const value = cashInDollars(cash, today);
    if (value === null) throw new Error('Missing cash value');
    return value;
  }

  const holdings = portfolio.holdings.filter(included);
  const transactions = portfolio.transactions.filter(included);
  return {
    available,
    requested,
    selected,
    excluded: names.length - available.length,
    laterStart: histories.some((one) => one.start !== start) ? start : undefined,
    holdings,
    portfolio: {
      ...portfolio,
      holdings,
      transactions,
      observations,
      accounts: Object.fromEntries(aligned.map(({ name, evenings }) => [name, evenings])),
      taxTypes: Object.fromEntries(Object.entries(taxTypes).filter(([name]) => chosen.includes(name))),
    },
    history: {
      ratesByDay,
      transactions,
      accounts: Object.fromEntries(
        aligned.map(({ name, evenings }) => [
          name,
          evenings.map((one) => ({ ...one, cash: dollars(one.day, one.cash) })),
        ]),
      ),
    },
  };
}
