import { sectorFunds } from '../../data/sample.ts';
import { figure } from '../../parts/figures.ts';
import { named as line } from '../../parts/named.ts';
import { calculate } from './calculate.ts';
import type { AttributionProps } from './feature.ts';

const endings = { month: 'month', year: 'year', twelveMonths: 'twelve-months' } as const;

export default function named(data: Omit<AttributionProps, 'query'>, account: string | null) {
  if (account !== null) return [];
  return (Object.keys(endings) as (keyof typeof endings)[]).flatMap((span) => {
    const { result, reason, sectors } = calculate(data, span);
    const one = (name: string, subject: string | null, value: number | undefined) =>
      line(`attribution.${name}.${endings[span]}`, subject, figure(value, reason ?? 'Not in the index.'));
    return [
      one('difference', null, result?.difference),
      one('by-sector', null, result?.bySectors),
      one('by-stock', null, result?.byStocks),
      ...sectorFunds.flatMap(({ name }) => {
        const sector = sectors.find((row) => row.name === name);
        return [one('sector.by-sector', name, sector?.bySectors), one('sector.by-stock', name, sector?.byStocks)];
      }),
    ];
  });
}
