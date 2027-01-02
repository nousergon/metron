import type { Sum } from '../../core/adds.ts';
import { amount } from '../../parts/figures.ts';
import type { Data } from '../types.ts';
import { calculate } from './calculate.ts';

export default function adds(data: Pick<Data, 'holdings' | 'market' | 'history' | 'freshness'>): Sum[] {
  const { sections, total } = calculate(data);
  return [
    ...sections.map(({ heading, rows }) => ({
      name: 'account',
      total: amount(heading.value),
      parts: rows.map(({ value }) => amount(value)),
    })),
    { name: 'total', total: amount(total.value), parts: sections.map(({ heading }) => amount(heading.value)) },
  ];
}
