import type { NamedFigure } from '../../core/compare.ts';
import { named as line } from '../../parts/named.ts';
import type { Data } from '../types.ts';
import { calculate, noOpenGains } from './calculate.ts';

export default function named(data: Pick<Data, 'portfolio' | 'market'>): Omit<NamedFigure, 'portfolio' | 'account'>[] {
  const { years, leftOut, open } = calculate(data);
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
  const openGain = (name: string, value: number) =>
    line(name, null, open.known ? value : { value: null, reason: noOpenGains });
  // As on the page: with sales or payments left out, the years are incomplete, or one is missing.
  return [
    openGain('tax.short-term', open.shortTerm),
    openGain('tax.long-term', open.longTerm),
    openGain('tax.losses', open.losses),
    line('income.left-out', null, leftOut),
    ...lines,
  ];
}
