import type { sample } from '../data/sample.ts';
import { type Observation, rateOn, together } from './account-return.ts';
import type { AccountLots } from './broker-lots.ts';
import { cashInDollars } from './evening.ts';
import type { RatesByDay } from './results.ts';
import type { Holding } from './values.ts';

type Sample = typeof sample.portfolio;
type Valued = Observation<Record<string, number> | null>;
type Evening = Omit<Valued, 'holdings' | 'shares'> & {
  holdings: number | null;
  shares: Record<string, number> | null;
};
/** The sample's form, with what a stored portfolio may not know. */
type Portfolio = Omit<
  Sample,
  'accounts' | 'taxTypes' | 'holdings' | 'lots' | 'members' | 'sectorMembers' | 'securities' | 'ratesByDay'
> & {
  /** An account without evenings has an empty list; one that is missing here is an error. */
  accounts: Record<string, readonly Evening[]>;
  holdings: (Holding & { account: string; kind?: string; name?: string | undefined })[];
  members: { day: string; rows: { symbol: string; weight: number; return: number | null }[] } | null;
  sectorMembers: { day: string; rows: readonly { symbol: string; sector: string | null; weight: number }[] } | null;
  /** What is known of a symbol, also of one that is sold. */
  securities: Readonly<Record<string, { kind: string; sector: string | null }>>;
  /** An account without a statement has none. */
  lots: Readonly<Record<string, AccountLots>>;
  ratesByDay: RatesByDay;
  taxTypes: Readonly<Record<string, string | null>>;
  /** The transactions with the day on which they count for returns, where that differs from their own day. */
  counted?: Sample['transactions'];
};
export type AccountRestriction = 'taxable';

function valued(one: Evening): one is Valued {
  return one.holdings !== null && one.shares !== null;
}

export function choose(
  { counted, ...portfolio }: Portfolio,
  accounts: readonly string[],
  restriction?: AccountRestriction,
) {
  const { ratesByDay, taxTypes } = portfolio;
  const names = Object.keys(taxTypes);
  const known = ({ account }: { account: string }) => Object.hasOwn(taxTypes, account);
  if (
    !names.length ||
    names.some((name) => !portfolio.accounts[name] || (!taxTypes[name] && taxTypes[name] !== null)) ||
    Object.keys(portfolio.accounts).length !== names.length ||
    !portfolio.holdings.every(known) ||
    !portfolio.transactions.every(known) ||
    !(counted ?? []).every(known)
  ) {
    throw new Error('Incomplete account data');
  }
  const requested = names.filter((name) => accounts.includes(name));
  const available = names.filter((name) => !restriction || taxTypes[name] === restriction);
  const selected = requested.filter((name) => available.includes(name));
  const chosen = selected.length ? selected : available;
  const included = ({ account }: { account: string }) => chosen.includes(account);

  const histories = chosen.map((name) => {
    const all = (portfolio.accounts[name] ?? []).toSorted((a, b) => a.day.localeCompare(b.day));
    if (new Set(all.map(({ day }) => day)).size !== all.length) throw new Error('Invalid account history');
    // An evening of unknown value is a gap in what is added up, like one that was missed.
    const evenings = all.filter(valued);
    return { name, all, evenings, days: new Set(evenings.map(({ day }) => day)) };
  });
  const recorded = histories.filter(({ days }) => days.size);
  const shared = recorded
    .map(({ days }) => days)
    .reduce((common, days) => common.intersection(days), new Set(recorded[0]?.days));
  const aligned = histories.map(({ name, evenings }) => ({
    name,
    evenings: evenings.filter(({ day }) => shared.has(day)),
  }));
  // A sum without the accounts that have no evenings would be too low.
  const complete = recorded.length === histories.length;
  const observations = complete
    ? Array.from(shared, (_, i) => together(aligned.flatMap(({ evenings }) => evenings[i] ?? [])))
    : [];
  const start = observations[0]?.day;

  /** Without a rate the cash is unknown, or an error if the evenings are to be added up. */
  function inDollars<T extends Evening>(all: readonly { name: string; evenings: readonly T[] }[], needed: boolean) {
    function dollars(day: string, cash: Evening['cash']) {
      if (cash === null) return null;
      const today = Object.fromEntries(
        Object.keys(cash).map((currency) => [currency, rateOn(ratesByDay, currency, day)]),
      );
      const value = cashInDollars(cash, today);
      if (value === null && needed) throw new Error('Missing cash value');
      return value;
    }
    return Object.fromEntries(
      all.map(({ name, evenings }) => [
        name,
        evenings.map(({ cash, ...one }) => ({ ...one, cash: dollars(one.day, cash) })),
      ]),
    );
  }

  const holdings = portfolio.holdings.filter(included);
  const transactions = portfolio.transactions.filter(included);
  return {
    available,
    requested,
    selected,
    excluded: names.length - available.length,
    laterStart: histories.some(({ evenings }) => evenings[0]?.day !== start) ? start : undefined,
    holdings,
    portfolio: {
      ...portfolio,
      holdings,
      transactions,
      observations,
      accounts: Object.fromEntries(aligned.map(({ name, evenings }) => [name, evenings])),
      lots: Object.fromEntries(Object.entries(portfolio.lots).filter(([name]) => chosen.includes(name))),
      taxTypes: Object.fromEntries(Object.entries(taxTypes).filter(([name]) => chosen.includes(name))),
      /** Taxed as income, whichever accounts are chosen. */
      deferredWithdrawals: portfolio.transactions.filter(
        (one) => one.kind === 'withdrawal' && taxTypes[one.account] === 'deferred',
      ),
    },
    history: {
      ratesByDay,
      /** For returns only: each on the day on which it counts. Lots and income take the portfolio's. */
      transactions: counted?.filter(included) ?? transactions,
      accounts: inDollars(aligned, true),
      /**
       * With the evenings that other accounts lack: what each account was worth last, not a history to add up. One of
       * unknown value or shares keeps only its cash.
       */
      recorded: inDollars(
        histories.map(({ name, all }) => ({
          name,
          evenings: all.map((one) => (valued(one) ? one : { ...one, holdings: null })),
        })),
        false,
      ),
    },
  };
}
