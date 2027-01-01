import { Chart } from '../../parts/chart.tsx';
import { type calculate, mostAccounts } from './calculate.ts';

type Props = { lines: ReturnType<typeof calculate>['growth']; accounts: number };

export function Growth({ lines, accounts }: Props) {
  const gaps = lines.some(({ points }) => points.some(({ value }) => value === null));
  return (
    <>
      <Chart title="Growth of 100" lines={lines} format="plain" />
      {gaps && (
        <p>
          A gap is an evening whose return is unknown. The line goes on after it without the change of that evening.
        </p>
      )}
      {accounts > mostAccounts && <p>Choose up to {mostAccounts} accounts to see a line for each of them.</p>}
    </>
  );
}
