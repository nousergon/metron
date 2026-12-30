import type { PricesNowResult } from '../../core/prices-now.ts';
import { Refresh } from '../../parts/refresh.tsx';
import { Table, writeFigure } from '../../parts/table.tsx';
import { queryParams } from '../../parts/table-address.ts';
import { calculate, modes, type Row } from './calculate.ts';
import type { HoldingsProps } from './feature.ts';
import { column } from './figures.ts';
import { groups } from './groups/list.ts';
import { gains } from './groups/position.ts';
import { day, dayPercent } from './groups/today.ts';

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

const value = column('value', 'Value', 'dollars', (row) => row.value);
const choices = { display: 'flex', flexWrap: 'wrap', gap: '0.25rem 0.75rem' } as const;

export default function Holdings({ query, ...data }: HoldingsProps) {
  const groupKey = ({ name }: (typeof groups)[number]) => name.toLowerCase();
  const group = groups.find((one) => groupKey(one) === query.group) ?? groups[0];
  const mode = (Object.keys(modes) as (keyof typeof modes)[]).find((key) => key === query.rows) ?? 'account';
  const { status, returns, ...table } = calculate(data, mode);
  const { total } = table;

  function link(field: string, key: string, name: string, active: boolean) {
    const params = queryParams(query);
    params.set(field, key);
    return (
      <a key={key} href={`?${params}`} aria-current={active ? 'true' : undefined}>
        {active ? <strong>{name}</strong> : name}
      </a>
    );
  }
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
              ...[...gains, day, dayPercent].map(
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
      <nav aria-label="Columns" style={choices}>
        {groups.map((one) => link('group', groupKey(one), one.name, one === group))}
      </nav>
      <nav aria-label="Rows" style={choices}>
        {Object.entries(modes).map(([key, name]) => link('rows', key, name, key === mode))}
      </nav>
      <Table<Row>
        {...table}
        query={query}
        pinLast={mode !== 'kind'}
        columns={[
          {
            key: 'symbol',
            title: 'Symbol',
            get: ({ name, description, note }) =>
              name + (description ? ` ${description}` : '') + (note ? ` * (${note})` : ''),
            sectionKey: (row) => row.name,
          },
          value,
          ...group.columns,
        ]}
        empty="No holdings."
      />
    </>
  );
}
