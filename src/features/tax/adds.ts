import type { Sum } from '../../core/adds.ts';
import { calculate } from './calculate.ts';
import type { TaxProps } from './feature.ts';

export default function adds(data: Omit<TaxProps, 'query'>): Sum[] {
  return calculate(data).years.map(({ total, shortTerm, longTerm, dividends, interest, distributions }) => ({
    name: 'income',
    total,
    parts: [shortTerm, longTerm, dividends, interest, distributions],
  }));
}
