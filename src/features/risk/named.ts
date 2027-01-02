import { factorFunds } from '../../data/sample.ts';
import { figure } from '../../parts/figures.ts';
import { named as line } from '../../parts/named.ts';
import { calculate } from './calculate.ts';
import type { RiskProps } from './feature.ts';

export default function named(data: Omit<RiskProps, 'query'>, account: string | null) {
  if (account !== null) return [];
  const { result, reason } = calculate(data);
  const one = (name: string, subject: string | null, value: number | undefined) =>
    line(`risk.${name}`, subject, figure(value, reason ?? ''));
  return [
    one('volatility', null, result?.volatility),
    one('from-factors', null, result?.fromFactors),
    one('from-stocks', null, result?.ownRisk),
    one('tracking-error', null, result?.trackingError),
    ...['Market', ...factorFunds.map(({ name }) => name)].map((name) => one('exposure', name, result?.exposures[name])),
  ];
}
