import { pricesNow } from '../../core/prices-now.ts';
import type { PeriodResult } from '../../core/results.ts';
import { own } from '../../core/values.ts';
import { amount, figure, missingRow, sumFigure } from '../../parts/figures.ts';
import position from '../../parts/position.ts';
import { heading, valuation } from '../../parts/positions.ts';
import { incompleteHistory, spans, spanTitles } from '../../parts/returns.ts';
import { day } from '../../parts/today.ts';
import type { AccountsProps } from './feature.ts';

const taxWords = {
  taxable: 'Taxable',
  deferred: 'Tax-deferred',
  free: 'Tax-free',
  unknown: 'Not known',
};

function returnOf(span: PeriodResult | null) {
  return figure(span?.afterCosts, span?.reason ?? incompleteHistory);
}

export function calculate({ holdings, market, history, freshness, portfolio }: Omit<AccountsProps, 'query'>) {
  const taxTypes: Readonly<Record<string, string | null>> = portfolio.taxTypes;
  const { today, byAccountRows } = valuation(market, pricesNow(market));
  const columns = [position, { columns: [day] }];
  function returns(names: string[]) {
    const { year, twelveMonths } = spans(history, new Set(names), today);
    return { year: returnOf(year), twelveMonths: returnOf(twelveMonths) };
  }

  const valued = byAccountRows(holdings, history, freshness).map(({ account, rows, stale, sharesKnown }) => {
    const held = rows.slice(0, -1);
    const cash = rows.at(-1)?.value ?? figure(null, 'Cash unavailable.');
    const missing = sharesKnown ? null : missingRow(account, 'Shares unavailable.');
    const value = held.length ? sumFigure(held) : (missing?.value ?? 0);
    const unknown = [cash, value].find((one) => amount(one) === null);
    const { cost, gain, dayChange, value: together } = heading(columns, account, rows, null);
    const row = {
      name: account,
      note: stale,
      tax: own(taxWords, own(taxTypes, account) ?? '') ?? taxWords.unknown,
      value,
      cash,
      cost,
      gain,
      together: unknown ?? together,
      dayChange,
      ...returns([account]),
    };
    const named = rows.map((one) => ({ ...one, name: `${account}: ${one.name}` }));
    return { row, rows: named, missing };
  });

  function sum(name: string, group: typeof valued) {
    const known = group.filter((one) => !one.missing);
    const left = group.flatMap(({ missing }) => (missing ? [missing] : []));
    const all = known.flatMap(({ rows }) => rows);
    const held = known.flatMap(({ row, rows }) =>
      rows.length > 1 ? rows.slice(0, -1) : [{ name: row.name, value: row.value }],
    );
    const cash = known.map(({ row }) => ({ name: row.name, value: row.cash }));
    const { cost, gain, dayChange, value: together } = heading(columns, name, [...all, ...left], null);
    return {
      name,
      note: undefined,
      tax: '',
      value: sumFigure([...held, ...left]),
      cash: sumFigure([...cash, ...left]),
      cost,
      gain,
      together,
      dayChange,
      ...returns(group.map(({ row }) => row.name)),
    };
  }

  const byTax = Map.groupBy(valued, ({ row }) => row.tax);
  const sections = Object.values(taxWords).flatMap((name) => {
    const group = byTax.get(name);
    return group ? [{ heading: sum(name, group), rows: group.map(({ row }) => row) }] : [];
  });
  const accounts = valued.map(({ row }) => row);
  const total = accounts.length ? sum('Total', valued) : null;
  return { accounts, sections, total, yearTitle: spanTitles(history, today).year };
}

export type Account = ReturnType<typeof calculate>['accounts'][number];
