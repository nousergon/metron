import { ROLLING_FROM, ROLLING_WINDOW } from '../../core/ratios.ts';
import { Chart } from '../../parts/chart.tsx';
import { type calculate, mostAccounts } from './calculate.ts';

type Result = ReturnType<typeof calculate>;

export function Growth({ lines, accounts }: { lines: Result['growth']; accounts: number }) {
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

export function Money({ lines }: { lines: Result['money'] }) {
  const unknown = lines.some(({ points }) => points.some(({ value }) => value === null));
  return (
    <>
      <Chart title="Value and money paid in" lines={lines} format="dollars" />
      <p>
        The space between the lines is the gain.
        {unknown &&
          ' A gap is an evening whose cash is unknown. After an evening that does not add up, the money paid in is unknown.'}
      </p>
    </>
  );
}

export function Rolling({ volatility, sharpe, moreDays, reason }: Result['rolling'] & { reason: string | null }) {
  if (!volatility.length) {
    return (
      <p>
        Volatility and Sharpe over time are not known.{' '}
        {moreDays ? `They need at least ${moreDays} more ${moreDays === 1 ? 'day' : 'days'}.` : reason}
      </p>
    );
  }
  const over = `over the last ${ROLLING_WINDOW} returns`;
  return (
    <>
      <Chart title={`Volatility ${over}`} lines={[{ name: 'Volatility', points: volatility }]} format="percent" />
      <Chart title={`Sharpe ${over}`} lines={[{ name: 'Sharpe', points: sharpe }]} format="plain" />
      <p>The first points are over fewer returns, from {ROLLING_FROM} on.</p>
    </>
  );
}
