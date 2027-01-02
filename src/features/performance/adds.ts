import type { Sum } from '../../core/adds.ts';
import type { PeriodResult } from '../../core/results.ts';
import { calculate } from './calculate.ts';
import type { PerformanceProps } from './feature.ts';

/** The page shows no money from outside where the evenings don't add up. */
function end(name: string, result: PeriodResult | null): Sum {
  if (!result) return { name, total: null, parts: [] };
  const { start, outsideMoney, gain, end, reason } = result;
  return { name, total: end, parts: [start, reason ? null : outsideMoney, gain] };
}

export default function adds(data: Omit<PerformanceProps, 'query'>): Sum[] {
  const { years, result } = calculate(data, 'everything');
  return [
    end('month', calculate(data, 'month').result),
    end('year', calculate(data, 'year').result),
    end('twelve-months', calculate(data, 'twelveMonths').result),
    end('everything', result),
    ...years.map((year) => end('calendar-year', year)),
  ];
}
