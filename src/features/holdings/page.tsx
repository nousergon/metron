import type { PricesNowResult } from '../../core/prices-now.ts';
import { Refresh } from '../../parts/refresh.tsx';
import { Table, writeFigure } from '../../parts/table.tsx';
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

const value = { key: 'value', title: 'Value', format: 'dollars', get: (row: Row) => row.value } as const;
const day = { key: 'day', title: 'Day ($)', format: 'signed dollars', get: (row: Row) => row.dayChange } as const;
const dayPercent = {
  key: 'day-percent',
  title: 'Day (%)',
  format: 'percent',
  phone: true,
  get: (row: Row) => row.dayShare,
} as const;
const gain = { key: 'gain', title: 'Gain ($)', format: 'signed dollars', get: (row: Row) => row.gain } as const;
const gainPercent = {
  key: 'gain-percent',
  title: 'Gain (%)',
  format: 'percent',
  phone: true,
  get: (row: Row) => row.share,
} as const;

export default function Holdings({ query, ...data }: HoldingsProps) {
  const { status, returns, ...table } = calculate(data);
  const { total } = table;
  return (
    <>
      <Refresh pauseMs={refreshPauseMs(status.state)} />
      <h1>Holdings</h1>
      <p>{priceLine(status)}</p>
      {total && (
        <dl
          aria-label="Account summary"
          className="metron-table"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 10rem), 1fr))',
            gap: '1rem',
          }}
        >
          {(
            [
              ['Holdings', writeFigure(total.holdings, 'dollars')],
              ['Cash', writeFigure(total.cash, 'dollars')],
              ['Total', writeFigure(value.get(total), value.format)],
              ...[gain, gainPercent, day, dayPercent].map(
                (column) => [column.title, writeFigure(column.get(total), column.format)] as const,
              ),
              ...returns.map(({ label, value }) => [label, writeFigure(value, 'percent')] as const),
            ] as const
          ).map(([label, written]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd style={{ margin: 0, fontWeight: 'bold' }}>{written}</dd>
            </div>
          ))}
        </dl>
      )}
      <Table<Row>
        {...table}
        query={query}
        pinLast
        columns={[
          {
            key: 'symbol',
            title: 'Symbol',
            get: (row) => (row.note ? `${row.name} * (${row.note})` : row.name),
            sectionKey: (row) => row.name,
          },
          value,
          day,
          dayPercent,
          { key: 'overnight', title: 'Before open (%)', format: 'percent', get: (row) => row.overnight },
          { key: 'since-open', title: 'Since open (%)', format: 'percent', get: (row) => row.sinceOpen },
          gain,
          gainPercent,
          { key: 'shares', title: 'Shares', format: 'number', get: (row) => row.shares },
          { key: 'cost', title: 'Cost', format: 'dollars', get: (row) => row.cost },
        ]}
        empty="No holdings."
      />
    </>
  );
}
