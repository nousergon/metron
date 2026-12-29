import type { PricesNowResult } from '../../core/prices-now.ts';
import { Refresh } from '../../parts/refresh.tsx';
import { Table } from '../../parts/table.tsx';
import { calculate, type Row } from './calculate.ts';
import type { HoldingsProps } from './feature.ts';

export function refreshPauseMs(state: PricesNowResult['state']) {
  return (state === 'open' || state === 'late' ? 1 : 15) * 60_000;
}

function priceLine({ state, day, at }: Omit<PricesNowResult, 'prices'>) {
  if (at) {
    const time = new Date(at).toLocaleTimeString('en-US', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    return state === 'open' ? `Live prices, ${time} in New York` : `Prices of ${time}, the newest we have`;
  }
  if (!day) return 'Price date unavailable.';
  const date = new Date(day).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  });
  return `Closing prices of ${date}`;
}

export default function Holdings({ query, ...data }: HoldingsProps) {
  const { status, ...table } = calculate(data);
  return (
    <>
      <Refresh pauseMs={refreshPauseMs(status.state)} />
      <h1>Holdings</h1>
      <p>{priceLine(status)}</p>
      <Table<Row>
        {...table}
        query={query}
        pinLast
        columns={[
          { key: 'symbol', title: 'Symbol', get: (row) => (row.note ? `${row.name} * (${row.note})` : row.name) },
          { key: 'value', title: 'Value', format: 'dollars', get: (row) => row.value },
          { key: 'day', title: 'Day ($)', format: 'signed dollars', get: (row) => row.dayChange },
          { key: 'day-percent', title: 'Day (%)', format: 'percent', phone: true, get: (row) => row.dayShare },
          { key: 'overnight', title: 'Before open (%)', format: 'percent', get: (row) => row.overnight },
          { key: 'since-open', title: 'Since open (%)', format: 'percent', get: (row) => row.sinceOpen },
          { key: 'gain', title: 'Gain ($)', format: 'signed dollars', get: (row) => row.gain },
          { key: 'gain-percent', title: 'Gain (%)', format: 'percent', phone: true, get: (row) => row.share },
          { key: 'shares', title: 'Shares', format: 'number', get: (row) => row.shares },
          { key: 'cost', title: 'Cost', format: 'dollars', get: (row) => row.cost },
        ]}
        empty="No holdings."
      />
    </>
  );
}
