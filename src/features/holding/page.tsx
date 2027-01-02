import accounting from '../../parts/accounting.ts';
import { Chart } from '../../parts/chart.tsx';
import { type Column, figure, type Row } from '../../parts/figures.ts';
import leverage from '../../parts/leverage.ts';
import position from '../../parts/position.ts';
import { Table, writeFigure } from '../../parts/table.tsx';
import { queryParams, selection } from '../../parts/table-address.ts';
import { day, dayPercent } from '../../parts/today.ts';
import trading, { dividendYield } from '../../parts/trading.ts';
import valuation from '../../parts/valuation.ts';
import { calculate, ranges, sharpeRow } from './calculate.ts';
import type { HoldingProps } from './feature.ts';

const reportGroups = [valuation, leverage, accounting];

/** What is compared with the other holdings of the sector. */
const besides = [
  ...[...valuation.columns, ...leverage.columns].filter(({ key }) =>
    ['pe', 'evToEbitda', 'debtToEquity'].includes(key),
  ),
  { ...dividendYield, title: 'Dividend yield at last close' },
].map((column) => ({ ...column, phone: column.key !== 'debtToEquity' }));

function complete(value: Row['value'] | undefined) {
  return typeof value === 'object' && !value.reported ? figure(null, value.reason) : value;
}

function summary(row: Row) {
  return (
    <>
      {row.note && <p>{row.note}</p>}
      <dl className="metron-table">
        <div>
          <dt>Value</dt>
          <dd>{writeFigure(complete(row.value), 'dollars')}</dd>
        </div>
        {[...position.columns, day, dayPercent].map((column) => (
          <div key={column.key}>
            <dt>{column.title}</dt>
            <dd>{writeFigure(complete(column.get(row)), column.format)}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function list(row: Row, columns: readonly Column[]) {
  return (
    <dl className="metron-table">
      {columns.map(({ key, title, get, format }) => {
        const figure = get(row);
        // The line above has the day, so only a missing figure needs a reason.
        const known = typeof figure === 'object' ? figure.value : null;
        return (
          <div key={key}>
            <dt>{title}</dt>
            <dd>{writeFigure(known ?? figure, format)}</dd>
          </div>
        );
      })}
    </dl>
  );
}

function report(row: Row) {
  const { company } = row;
  if (!company) return null;
  const { reportDay, reasons } = company;
  const known = [company.valuation, company.leverage, company.accounting].some((group) =>
    Object.values(group).some((one) => one !== null),
  );
  return (
    <>
      <h2>The company</h2>
      {/* Without a usable report, all figures lack for one reason. */}
      <p>{known ? `Report of ${reportDay}` : `No figures: ${reasons.revenue}.`}</p>
      {known &&
        reportGroups.map(({ name, columns }) => (
          <section key={name}>
            <h3>{name}</h3>
            {list(row, columns)}
          </section>
        ))}
    </>
  );
}

function money(title: string, value: number | null, reason: string) {
  return (
    <>
      {title} {writeFigure(figure(value, reason), 'dollars')}
    </>
  );
}

function performed(label: string, value: number | null | undefined) {
  return label === sharpeRow
    ? writeFigure(figure(value, 'Insufficient price history, or prices that never changed.'), 'ratio')
    : writeFigure(figure(value, 'Insufficient price history.'), 'percent');
}

export default function Holding({ query, ...data }: HoldingProps) {
  const result = calculate(data, query);
  if (!result) return <p>Not in this portfolio.</p>;
  const { symbol, position, accounts, lines, events, performance, spy, annual, open, sold } = result;
  function lots(title: string, rows: typeof open | typeof sold) {
    if (!rows.length) return null;
    return (
      <section className="metron-table">
        <h3>{title}</h3>
        <ul>
          {rows.map((lot, i) => (
            <li key={`${lot.account}-${lot.acquired}-${i}`}>
              {lot.account} · {lot.acquired ?? '— date unknown'} ·{' '}
              {lot.term === 'unknown' ? '— term unknown' : `${lot.term}-term`}
              {'closed' in lot && ` · sold ${lot.closed}`} · {writeFigure(lot.quantity, 'number')} shares ·{' '}
              {'closed' in lot
                ? money('Proceeds', lot.proceeds, 'Missing proceeds or exchange rate.')
                : money('Value', lot.value, 'Missing price or exchange rate.')}{' '}
              · {money('Cost', lot.cost, 'Missing cost or exchange rate.')} · Gain{' '}
              {writeFigure(figure(lot.gain, 'Missing cost, price or exchange rate.'), 'signed dollars')}
            </li>
          ))}
        </ul>
      </section>
    );
  }
  return (
    <>
      <h1>{symbol}</h1>
      <h2>Position</h2>
      {position ? summary(position) : <p>No current position.</p>}
      {accounts.length > 0 && (
        <section>
          <h2>By account</h2>
          {accounts.map((row) => (
            <section key={row.name}>
              <h3>{row.name}</h3>
              {summary(row)}
            </section>
          ))}
        </section>
      )}
      <h2>The price</h2>
      {lines.length ? (
        <>
          <nav className="choices" aria-label="Price history">
            {Object.entries(ranges).map(([range, title]) => (
              <a
                key={range}
                href={`?${queryParams({ symbol, ...selection(query), range })}`}
                aria-current={range === result.range ? 'true' : undefined}
              >
                {title}
              </a>
            ))}
          </nav>
          <Chart title="Prices from 100 · ▲ Purchase · ▼ Sale" lines={lines} events={events} format="plain" />
        </>
      ) : (
        <p>No price history.</p>
      )}
      <h2>How it did</h2>
      <table className="metron-table">
        <caption>
          Returns with dividends through {result.end}
          {result.spyEnd && result.spyEnd !== result.end && ` · SPY through ${result.spyEnd}`}
        </caption>
        <thead>
          <tr>
            <th>Period</th>
            <th>{symbol}</th>
            <th>SPY</th>
          </tr>
        </thead>
        <tbody>
          {(Object.keys(performance) as (keyof typeof performance)[]).map((label) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td>{performed(label, performance[label])}</td>
              <td>{performed(label, spy[label])}</td>
            </tr>
          ))}
          <tr>
            <th scope="row">Lead over SPY (one year)</th>
            <td>{writeFigure(result.lead, 'percent')}</td>
            <td />
          </tr>
        </tbody>
      </table>
      {position?.closeDay && (
        <>
          <h2>{trading.name}</h2>
          <p>At the close of {position.closeDay}</p>
          {list(position, [...trading.columns, dividendYield])}
        </>
      )}
      {position && report(position)}
      {result.sector && (
        <section>
          <h2>Same sector: {result.sector.name}</h2>
          <Table<Row>
            fixed
            query={query}
            sections={[{ rows: result.sector.rows }]}
            total={null}
            empty=""
            columns={[
              {
                key: 'name',
                title: 'Symbol',
                get: ({ name, description }) => name + (description ? ` ${description}` : ''),
                detail: ({ name }) =>
                  name !== symbol && (
                    <a href={`?${queryParams({ symbol: name, ...selection(query) })}`} aria-label={`View ${name}`}>
                      View{' '}
                    </a>
                  ),
              },
              ...besides,
            ]}
          />
        </section>
      )}
      <h2>Lots</h2>
      {result.incomplete && <p>Incomplete lot history.</p>}
      {lots('Open', open)}
      {lots('Sold', sold)}
      <h2>Dividends</h2>
      {annual.leftOut ? (
        <p>— Missing exchange rate.</p>
      ) : annual.years.length ? (
        annual.years.map((one) => (
          <p key={one.year}>
            {one.year} {writeFigure(one.dividends, 'dollars')}
          </p>
        ))
      ) : (
        <p>— No dividends recorded.</p>
      )}
      <p>Last twelve months as a share of value</p>
      {writeFigure(figure(result.yieldShare, result.yieldReason ?? 'Position value unavailable or zero.'), 'percent')}
    </>
  );
}
