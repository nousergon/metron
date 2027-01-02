import { pricesNow } from '../../core/prices-now.ts';
import type { PeriodResult } from '../../core/results.ts';
import { own } from '../../core/values.ts';
import { figure, type Row, sumFigure } from '../../parts/figures.ts';
import { heading, valuation } from '../../parts/positions.ts';
import { incompleteHistory, spans, spanTitles } from '../../parts/returns.ts';
import type { Figure } from '../../parts/table.tsx';
import { day } from '../../parts/today.ts';
import type { AccountsProps } from './feature.ts';

const taxWords: Readonly<Record<string, string>> = {
  taxable: 'Taxable',
  deferred: 'Tax-deferred',
  free: 'Tax-free',
};

const amount = (value: Figure) => (typeof value === 'number' ? value : value.value);

function returnOf(span: PeriodResult | null) {
  return figure(span?.afterCosts, span?.reason ?? incompleteHistory);
}

export function calculate({ holdings, market, history, freshness, portfolio }: Omit<AccountsProps, 'query'>) {
  const taxTypes: Readonly<Record<string, string | null>> = portfolio.taxTypes;
  const { today, byAccountRows } = valuation(market, pricesNow(market));
  const valued = byAccountRows(holdings, history, freshness).map(({ account, rows, stale, sharesKnown }) => {
    const held = rows.slice(0, -1);
    const cash = rows.at(-1)?.value ?? figure(null, 'Cash unavailable.');
    const empty = sharesKnown ? 0 : figure(null, 'Shares unavailable.');
    const value = held.length ? sumFigure(held) : empty;
    const unknown = [cash, value].find((one) => amount(one) === null);
    return { account, rows, held, stale, sharesKnown, cash, value, together: unknown ?? sumFigure(rows) };
  });

  const named = (account: string, rows: readonly Row[]) =>
    rows.map((row) => ({ ...row, name: `${account}: ${row.name}` }));
  const columns = [{ columns: [day] }];
  const all = valued.flatMap(({ account, rows }) => named(account, rows));
  const accounts = valued.map(({ account, rows, stale, cash, value, together }) => {
    const { year, twelveMonths } = spans(history, new Set([account]), today);
    return {
      name: account,
      note: stale,
      tax: taxWords[own(taxTypes, account) ?? ''] ?? 'Not known',
      value,
      cash,
      together,
      dayChange: heading(columns, account, rows, null).dayChange,
      year: returnOf(year),
      twelveMonths: returnOf(twelveMonths),
    };
  });
  const { year, twelveMonths } = spans(history, new Set(valued.map((one) => one.account)), today);
  const total = {
    name: 'Total',
    note: undefined,
    tax: '',
    value: sumFigure(
      valued.flatMap(({ account, held, value }) => (held.length ? named(account, held) : [{ name: account, value }])),
    ),
    cash: sumFigure(valued.map(({ account, cash }) => ({ name: account, value: cash }))),
    // The total of the holdings page: what has no value is named, and an account of unknown shares is left out whole.
    together: sumFigure(
      valued.flatMap(({ account, rows, sharesKnown, together }) =>
        sharesKnown ? named(account, rows) : [{ name: account, value: together }],
      ),
    ),
    dayChange: heading(columns, 'Total', all, null).dayChange,
    year: returnOf(year),
    twelveMonths: returnOf(twelveMonths),
  };
  return { accounts, total: accounts.length ? total : null, yearTitle: spanTitles(history, today).year };
}

export type Account = ReturnType<typeof calculate>['accounts'][number];
