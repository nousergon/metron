import type { PricesNowResult } from '../../core/prices-now.ts';
import { Table } from '../../parts/table.tsx';
import { calculate, modes, type Row } from './calculate.ts';
import type { HoldingsProps } from './feature.ts';
import { groups } from './groups/list.ts';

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
  const group = groups.find((one) => one.name.toLowerCase() === query.group) ?? groups[0];
  const mode = (Object.keys(modes) as (keyof typeof modes)[]).find((key) => key === query.rows) ?? 'account';
  const { status, ...table } = calculate(data, mode);

  const params = new URLSearchParams();
  for (const [name, values] of Object.entries(query)) {
    for (const item of typeof values === 'string' ? [values] : (values ?? [])) params.append(name, item);
  }

  function link(key: string, value: string, label: string, active: boolean) {
    const address = new URLSearchParams(params);
    address.set(key, value);
    return (
      <span key={value}>
        <a href={`?${address}`} aria-current={active ? 'true' : undefined}>
          {active ? <strong>{label}</strong> : label}
        </a>{' '}
      </span>
    );
  }

  return (
    <>
      <h1>Holdings</h1>
      <p>{priceLine(status)}</p>
      <nav aria-label="Columns">
        {groups.map((one) => link('group', one.name.toLowerCase(), one.name, one === group))}
      </nav>
      <nav aria-label="Rows">{Object.entries(modes).map(([key, label]) => link('rows', key, label, key === mode))}</nav>
      <Table<Row>
        {...table}
        query={query}
        pinLast={mode !== 'kind'}
        columns={[
          {
            key: 'symbol',
            title: 'Symbol',
            get: (row) =>
              (row.note ? `${row.name} * (${row.note})` : row.name) + (row.description ? ` ${row.description}` : ''),
          },
          { key: 'value', title: 'Value', format: 'dollars', get: (row) => row.value },
          ...group.columns,
        ]}
        empty="No holdings."
      />
    </>
  );
}
