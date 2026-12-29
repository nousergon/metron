import { Chart } from '../../parts/chart.tsx';
import type { Props } from '../types.ts';

const DAYS = 90;

export default function About({ holdings, history }: Props<'holdings' | 'history'>) {
  const accounts = new Set(holdings.map((one) => one.account));
  return (
    <>
      <h1>About Metron</h1>
      <p>
        Metron shows what you own and how your portfolio changes over time. It reads your accounts without placing
        trades or giving advice.
      </p>
      <p>
        {accounts.size} accounts and {holdings.length} holdings
      </p>
      <Chart
        title={`Sample account values (last ${DAYS} days)`}
        format="dollars"
        lines={Object.entries(history.accounts).map(([name, evenings]) => ({
          name,
          points: evenings.slice(-DAYS).map(({ day, cash, holdings }) => ({
            day,
            value: cash === null ? null : cash + holdings,
          })),
        }))}
      />
    </>
  );
}
