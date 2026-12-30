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

export default function Holdings({ query, ...data }: HoldingsProps) {
  const groupKey = ({ name }: (typeof groups)[number]) => name.toLowerCase();
  const group = groups.find((one) => groupKey(one) === query.group) ?? groups[0];
  const mode = (Object.keys(modes) as (keyof typeof modes)[]).find((key) => key === query.rows) ?? 'account';
  const { status, returns, marketFunds, moved, ...table } = calculate(data, mode);
  const { total } = table;
  const leaders = [...moved.gains, ...moved.losses];
  const percent = (change: number | null) => (change === null ? '—' : writeFigure(change, 'percent'));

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
        <dl aria-label="Account summary" className="metron-table">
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
              <dd>{written}</dd>
            </div>
          ))}
        </dl>
      )}
      <section className="metron-table" aria-label="Funds today">
        <div className="wide-only choices">
          {marketFunds.map(({ symbol, today }) => (
            <span key={symbol}>
              {symbol} {percent(today)}
            </span>
          ))}
        </div>
      </section>
      <nav aria-label="Columns" className="choices">
        {groups.map((one) => link('group', groupKey(one), one.name, one === group))}
      </nav>
      <nav aria-label="Rows" className="choices">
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
            get: ({ name, description, note, closeDay }) =>
              name +
              (description ? ` ${description}` : '') +
              (note ? ` * (${note})` : '') +
              (group.atClose && closeDay ? ` at the close of ${closeDay}` : ''),
            sectionKey: (row) => row.name,
          },
          value,
          ...group.columns,
        ]}
        empty="No holdings."
      />
      <h2>The market</h2>
      <p>These prices and returns belong to funds that track the indexes shown.</p>
      <dl className="metron-table">
        {marketFunds.map(({ symbol, index, price, today, month, year, twelveMonths }) => (
          <div key={symbol}>
            <dt>
              {symbol} ({index})
            </dt>
            <dd>{price === null ? '—' : writeFigure(price, 'dollars')}</dd>
            <dd>Today {percent(today)}</dd>
            <dd>This month {percent(month)}</dd>
            <dd>This year {percent(year)}</dd>
            <dd>Twelve months {percent(twelveMonths)}</dd>
          </div>
        ))}
      </dl>
      <h2>What moved</h2>
      {leaders.length ? (
        <dl className="metron-table">
          {leaders.map(({ holdingIndex, name, dayChange, dayShare }) => (
            <div key={holdingIndex}>
              <dt>{name}</dt>
              <dd>
                {writeFigure(dayChange, 'signed dollars')} ({percent(dayShare)})
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p>{moved.missing ? 'No known moves today.' : 'Nothing moved today.'}</p>
      )}
      <p>Holdings without a price or change today: {moved.missing}</p>
    </>
  );
}
