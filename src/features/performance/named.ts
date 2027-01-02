import type { NamedFigure } from '../../core/compare.ts';
import { named as line } from '../../parts/named.ts';
import type { Data } from '../types.ts';
import { calculate, moneyAndRisk, spans, yearFigure } from './calculate.ts';

/** `worstFall` and "Worst fall" are both `worst-fall` in a name. */
const plain = (text: string) => text.replace(/[ A-Z]+/g, (one) => `-${one.trim().toLowerCase()}`).replace(/^-/, '');

export default function named(
  data: Pick<Data, 'holdings' | 'market' | 'history' | 'freshness' | 'portfolio'>,
): Omit<NamedFigure, 'portfolio' | 'account'>[] {
  return [
    ...(Object.keys(spans) as (keyof typeof spans)[]).flatMap((span) => {
      const { moneyWeighted, risks } = moneyAndRisk(calculate(data, span));
      return [
        line(`return.money-weighted.${plain(span)}`, null, moneyWeighted),
        ...risks.map(({ title, figure }) => line(`${plain(title)}.${plain(span)}`, null, figure)),
      ];
    }),
    ...calculate(data).years.flatMap((row) => [
      line('gain.year', String(row.year), yearFigure(row, 'gain')),
      line('return.year-of', String(row.year), yearFigure(row, 'afterCosts')),
    ]),
  ];
}
