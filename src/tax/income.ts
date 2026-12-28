/** Income by calendar year: gains by term, dividends, interest and withdrawals from tax-deferred accounts. */
import type { Closed } from '../core/broker-lots.ts';
import { type ClosedLot, type EnteredCost, lots } from '../core/lots.ts';
import type { Transaction } from '../core/transactions.ts';
import { closedInDollars, type RatesByDay, rateOn } from './dollars.ts';

export type IncomeYear = {
  year: number;
  shortTerm: number;
  longTerm: number;
  dividends: number;
  interest: number;
  distributions: number;
  total: number;
};

export type IncomeResult = {
  years: IncomeYear[];
  leftOut: number;
};

export type IncomeInput = {
  transactions: readonly Transaction[];
  ratesByDay: RatesByDay;
  taxDeferredAccounts: readonly string[];
  closed?: readonly Closed[];
  enteredCosts?: readonly EnteredCost[];
};

type Part = 'shortTerm' | 'longTerm' | 'dividends' | 'interest' | 'distributions';

/** Adds the income of each year, newest first. The input is not changed. */
export function income({
  transactions,
  ratesByDay,
  taxDeferredAccounts,
  enteredCosts,
  closed,
}: IncomeInput): IncomeResult {
  const deferred = new Set(taxDeferredAccounts);
  const sales = (closed ?? lots(transactions, enteredCosts).closed).filter((lot) => !deferred.has(lot.account));
  const known = sales.filter((lot): lot is ClosedLot => lot.closed !== null && lot.proceeds !== null);
  const years = new Map<number, IncomeYear>();
  let leftOut = sales.length - known.length;

  function add(day: string, part: Part, value: number): void {
    const year = Number(day.slice(0, 4));
    let row = years.get(year);
    if (row === undefined) {
      row = { year, shortTerm: 0, longTerm: 0, dividends: 0, interest: 0, distributions: 0, total: 0 };
      years.set(year, row);
    }
    row[part] += value;
    row.total += value;
  }

  for (const lot of closedInDollars(known, ratesByDay)) {
    if (lot.gain === null || lot.term === 'unknown') {
      leftOut += 1;
      continue;
    }
    add(lot.closed, lot.term === 'long' ? 'longTerm' : 'shortTerm', lot.gain);
  }

  for (const one of transactions) {
    if (one.kind === 'dividend' || one.kind === 'interest') {
      if (deferred.has(one.account)) continue;
      const rate = rateOn(ratesByDay, one.currency, one.date);
      if (rate === null) {
        leftOut += 1;
        continue;
      }
      add(one.date, one.kind === 'dividend' ? 'dividends' : 'interest', one.amount * rate);
    } else if (one.kind === 'withdrawal') {
      if (!deferred.has(one.account)) continue;
      const rate = rateOn(ratesByDay, one.currency, one.date);
      if (rate === null) {
        leftOut += 1;
        continue;
      }
      add(one.date, 'distributions', one.amount * rate);
    }
  }

  return { years: [...years.values()].sort((a, b) => b.year - a.year), leftOut };
}
