import type { NamedFigure } from '../../core/compare.ts';
import { named as line } from '../../parts/named.ts';
import type { Data } from '../types.ts';
import { calculate } from './calculate.ts';

export default function named(data: Pick<Data, 'portfolio' | 'market'>): Omit<NamedFigure, 'portfolio' | 'account'>[] {
  const { years, leftOut } = calculate(data);
  const lines = years.flatMap((row) => {
    const year = String(row.year);
    return [
      line('income.short-term', year, row.shortTerm),
      line('income.long-term', year, row.longTerm),
      line('income.dividends', year, row.dividends),
      line('income.interest', year, row.interest),
      line('income.distributions', year, row.distributions),
      line('income.total', year, row.total),
    ];
  });
  // As on the page: with sales or payments left out, the years are incomplete, or one is missing.
  return [line('income.left-out', null, leftOut), ...lines];
}
