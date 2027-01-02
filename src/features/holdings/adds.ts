import type { Sum } from '../../core/adds.ts';
import { complete } from '../../parts/figures.ts';
import type { Data } from '../types.ts';
import { calculate } from './calculate.ts';

export default function adds(data: Pick<Data, 'holdings' | 'market' | 'history' | 'freshness'>): Sum[] {
  const { sections, total } = calculate(data);
  return [
    ...sections.map(({ heading, rows }) => ({
      name: 'account',
      total: complete(heading.value),
      parts: rows.map(({ value }) => complete(value)),
    })),
    { name: 'total', total: complete(total.value), parts: sections.map(({ heading }) => complete(heading.value)) },
  ];
}
