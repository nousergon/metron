import { figure as known } from '../../parts/figures.ts';
import { type Figure, Table, writeFigure } from '../../parts/table.tsx';
import { queryParams } from '../../parts/table-address.ts';
import { calculate, defaultSpan, moneyAndRisk, spans, yearFigure } from './calculate.ts';
import { Growth, Money, Rolling } from './charts.tsx';
import type { PerformanceProps } from './feature.ts';
import { Why } from './why.tsx';

const indexReason = 'SPY prices do not cover the full span.';

type Format = Parameters<typeof writeFigure>[1];

function write(one: Figure, format: Format = 'percent') {
  return writeFigure(typeof one === 'number' ? one : { ...one, reported: true }, format);
}

function figure(value: number | null | undefined, reason: string, format?: Format) {
  return write(known(value, reason), format);
}

type Year = ReturnType<typeof calculate>['years'][number];

function Years({ years }: { years: Year[] }) {
  const amounts = [
    ['start', 'Start', 'dollars'],
    ['outsideMoney', 'Money from outside', 'signed dollars'],
    ['gain', 'Gain', 'signed dollars'],
    ['end', 'End', 'dollars'],
  ] as const;
  return (
    <table className="metron-table">
      <thead>
        <tr>
          <th scope="col">Year</th>
          {amounts.map(([key, title]) => (
            <th key={key} scope="col" className="wide-only">
              {title}
            </th>
          ))}
          <th scope="col">Return</th>
          <th scope="col">SPY</th>
        </tr>
      </thead>
      {years.map((row) => {
        const cells = amounts.map(([key, title, format]) => ({
          title,
          written: write(yearFigure(row, key), format),
        }));
        return (
          <tbody key={row.year}>
            <tr>
              <th scope="row">
                <span className="wide-only">{row.year}</span>
                <details className="phone-only row-toggle">
                  <summary aria-controls={String(row.year)}>{row.year}</summary>
                </details>
              </th>
              {cells.map(({ title, written }) => (
                <td key={title} className="wide-only">
                  {written}
                </td>
              ))}
              <td>
                {write(yearFigure(row, 'afterCosts'))}
                {row.afterCosts === null && row.holdingsAlone !== null && (
                  <div>Holdings alone {write(yearFigure(row, 'holdingsAlone'))}</div>
                )}
              </td>
              <td>{figure(row.index, indexReason)}</td>
            </tr>
            <tr className="phone-only row-more" id={String(row.year)}>
              <td colSpan={3}>
                <dl>
                  {cells.map(({ title, written }) => (
                    <div key={title}>
                      <dt>{title}</dt>
                      <dd>{written}</dd>
                    </div>
                  ))}
                </dl>
              </td>
            </tr>
          </tbody>
        );
      })}
      {!years.length && (
        <tbody>
          <tr>
            <td colSpan={3}>Incomplete account history.</td>
          </tr>
        </tbody>
      )}
    </table>
  );
}

type Evening = ReturnType<typeof calculate>['evenings'][number];

/** The first evening has no evening before it, so its last two figures are empty. */
function Evenings({ rows, count, query }: { rows: Evening[]; count: number } & Pick<PerformanceProps, 'query'>) {
  return (
    <details>
      <summary>Evenings</summary>
      <p>{count > rows.length ? `The newest ${rows.length} of ${count} evenings.` : `${count} evenings.`}</p>
      <Table<Evening>
        fixed
        query={query}
        sections={rows.length ? [{ rows }] : []}
        total={null}
        empty="No complete evenings."
        columns={[
          { key: 'day', title: 'Day', get: (row) => row.day },
          { key: 'value', title: 'Value', format: 'dollars', get: (row) => known(row.value, 'Cash unknown.') },
          {
            key: 'outside',
            title: 'Money from outside',
            format: 'signed dollars',
            get: ({ change }) => change && known(change.addsUp ? change.outsideMoney : null, change.reason ?? ''),
          },
          {
            key: 'return',
            title: 'Return',
            format: 'percent',
            get: ({ change }) => change && known(change.return, change.reason ?? ''),
          },
        ]}
      />
    </details>
  );
}

export default function Performance({ query, ...data }: PerformanceProps) {
  const span = (Object.keys(spans) as (keyof typeof spans)[]).find((key) => key === query.span) ?? defaultSpan;
  const all = calculate(data, span);
  const { result, years, index, growth, money, rolling, evenings, eveningCount, difference, reason } = all;
  const { unavailable, moneyWeighted, risks } = moneyAndRisk(all);
  const after = result?.afterCosts;
  return (
    <>
      <h1>Performance</h1>
      <nav aria-label="Span" className="choices">
        {Object.entries(spans).map(([key, title]) => {
          const params = queryParams(query);
          params.set('span', key);
          return (
            <a key={key} href={`?${params}`} aria-current={key === span ? 'true' : undefined}>
              {key === span ? <strong>{title}</strong> : title}
            </a>
          );
        })}
      </nav>
      {result && (
        <p>
          From {result.from} to {result.to}.
          {reason && ` Earlier history is excluded because the account did not reconcile (${reason}).`}
        </p>
      )}
      <div className="choices metron-table">
        <div>
          <h2>Return after costs {after != null && writeFigure(after, 'percent')}</h2>
          {after == null && figure(null, unavailable ?? 'Account return unavailable.')}
        </div>
        <div>
          <h3>Per year {result?.afterCostsPerYear != null && writeFigure(result.afterCostsPerYear, 'percent')}</h3>
          {result?.afterCostsPerYear == null && figure(null, unavailable ?? 'Need at least 30 days.')}
        </div>
      </div>
      {after == null && result?.holdingsAlone != null && (
        <p>Return of the holdings alone {writeFigure(result.holdingsAlone, 'percent')}</p>
      )}
      <dl className="metron-table">
        <div>
          <dt>Return for the money paid in</dt>
          <dd>{write(moneyWeighted)}</dd>
          <dd>
            <small>It also reflects when you paid money in.</small>
          </dd>
        </div>
        <div>
          <dt>Before costs</dt>
          <dd>{figure(result?.beforeCosts, unavailable ?? 'Return unavailable.')}</dd>
        </div>
        <div>
          <dt>Costs</dt>
          <dd>{figure(result?.costs, unavailable ?? 'Costs unavailable.', 'dollars')}</dd>
        </div>
        <div>
          <dt>S&amp;P 500 (SPY), with dividends</dt>
          <dd>{figure(index, indexReason)}</dd>
        </div>
        <div>
          <dt>Difference from SPY</dt>
          <dd>{figure(difference, unavailable ?? indexReason)}</dd>
        </div>
      </dl>
      <Growth lines={growth} accounts={Object.keys(data.history.accounts).length} />
      <Money lines={money} />
      <Rolling {...rolling} reason={unavailable} />
      <h2>Risk</h2>
      <dl className="metron-table">
        {risks.map(({ title, format, meaning, figure }) => (
          <div key={title}>
            <dt>{title}</dt>
            <dd>{write(figure, format)}</dd>
            <dd>
              <small>{meaning}</small>
            </dd>
          </div>
        ))}
      </dl>
      <Why result={all.why} query={query} />
      <h2>Calendar years</h2>
      <Years years={years} />
      <Evenings rows={evenings} count={eveningCount} query={query} />
    </>
  );
}
