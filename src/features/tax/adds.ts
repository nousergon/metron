import type { Sum } from '../../core/adds.ts';
import { calculate } from './calculate.ts';
import type { TaxProps } from './feature.ts';

export default function adds(data: Omit<TaxProps, 'query'>): Sum[] {
  const { years, leftOut } = calculate(data);
  // What is left out lacks in the kinds and in the total alike, and nobody knows of which year it is.
  if (leftOut) return [{ name: 'income', total: null, parts: [] }];
  return years.map(({ total, shortTerm, longTerm, dividends, interest, distributions }) => ({
    name: 'income',
    total,
    parts: [shortTerm, longTerm, dividends, interest, distributions],
  }));
}
