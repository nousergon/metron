import type { PricesNowResult } from '../../core/prices-now.ts';
import { Refresh } from '../../parts/refresh.tsx';
import { Table } from '../../parts/table.tsx';
import { queryParams } from '../../parts/table-address.ts';
import { calculate, modes, type Row } from './calculate.ts';
import type { HoldingsProps } from './feature.ts';
import { groups } from './groups/list.ts';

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
  const keyOf = ({ name }: (typeof groups)[number]) => name.toLowerCase();
  const group = groups.find((one) => keyOf(one) === query.group) ?? groups[0];
  const mode = (Object.keys(modes) as (keyof typeof modes)[]).find((key) => key === query.rows) ?? 'account';
  const { status, ...table } = calculate(data, mode);
  function link(key: string, value: string, name: string, selected: boolean) {
    const params = queryParams(query);
    params.set(key, value);
    return (
      <span key={value}>
        <a href={`?${params}`} aria-current={selected ? 'true' : undefined}>
          {selected ? <strong>{name}</strong> : name}
        </a>{' '}
      </span>
    );
  }
  return (
    <>
      <Refresh pauseMs={refreshPauseMs(status.state)} />
      <h1>Holdings</h1>
      <p>{priceLine(status)}</p>
      <nav aria-label="Columns">{groups.map((one) => link('group', keyOf(one), one.name, one === group))}</nav>
      <nav aria-label="Rows">{Object.entries(modes).map(([key, name]) => link('rows', key, name, key === mode))}</nav>
      <Table<Row>
        {...table}
        query={query}
        pinLast={mode !== 'kind'}
        columns={[
          {
            key: 'symbol',
            title: 'Symbol',
            get: (row) =>
              row.name + (row.description ? ` ${row.description}` : '') + (row.note ? ` * (${row.note})` : ''),
          },
          { key: 'value', title: 'Value', format: 'dollars', get: (row) => row.value },
          ...group.columns,
        ]}
        empty="No holdings."
      />
    </>
  );
}
