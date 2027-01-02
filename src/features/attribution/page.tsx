import { Table, writeFigure } from '../../parts/table.tsx';
import { queryParams } from '../../parts/table-address.ts';
import { calculate, defaultSpan, type Sector, type Stock, spans } from './calculate.ts';
import type { AttributionProps } from './feature.ts';

const share = new Intl.NumberFormat('en-US', { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 });

function Missing({ all }: { all: ReturnType<typeof calculate> }) {
  const { members, period, missing, held } = all;
  if (!members) return <p>There are no figures, because there is no list of the index's members.</p>;
  if (!period) return <p>There are no figures, because there are no two evenings after days of trading.</p>;
  const between = `${period.from} to ${period.to}`;
  if (missing.length) {
    return (
      <p>
        There are no figures, because these have no price for each day from {between}: {missing.join(', ')}.
      </p>
    );
  }
  if (!held) return <p>No holdings on {period.from}.</p>;
  return (
    <p>
      There are no figures from {between}. They need a stock with a sector and prices, no share that was sold short, and
      a sector for each member of the index.
    </p>
  );
}

export default function Attribution({ query, ...data }: AttributionProps) {
  const chosen = (Object.keys(spans) as (keyof typeof spans)[]).find((key) => key === query.span) ?? defaultSpan;
  const all = calculate(data, chosen);
  const { period, result, sectors, total, stocks, withoutValue, covered } = all;
  return (
    <>
      <h1>Attribution</h1>
      <nav aria-label="Span" className="choices">
        {Object.entries(spans).map(([key, title]) => {
          const params = queryParams(query);
          params.set('span', key);
          return (
            <a key={key} href={`?${params}`} aria-current={key === chosen ? 'true' : undefined}>
              {key === chosen ? <strong>{title}</strong> : title}
            </a>
          );
        })}
      </nav>
      {!result && <Missing all={all} />}
      {result && period && (
        <>
          <p>
            From {period.from} to {period.to}, with the shares held on the first of these days. What was bought or sold
            later doesn't count. All returns are without dividends.
          </p>
          <dl className="metron-table">
            {(
              [
                ['Difference from the S&P 500', result.difference, 'Our return less that of the index, in points.'],
                ['By sectors', result.bySectors, 'From holding more or less of a sector than the index.'],
                ['By stocks', result.byStocks, 'From stocks that did better or worse than their sector.'],
                ['Our stocks', result.portfolio, 'The return of the stocks that count here.'],
                ['S&P 500', result.index, 'Worked out from the funds of its sectors.'],
              ] as const
            ).map(([title, value, meaning]) => (
              <div key={title}>
                <dt>{title}</dt>
                <dd>{writeFigure(value, 'points')}</dd>
                <dd>
                  <small>{meaning}</small>
                </dd>
              </div>
            ))}
          </dl>
          {covered !== null && result.leftOut.length + withoutValue.length > 0 && (
            <p>
              These figures cover {withoutValue.length > 0 && 'at most '}
              {share.format(covered)} of the value.
              {result.leftOut.length > 0 &&
                ` Left out are funds, bonds and stocks without a sector or a price: ${result.leftOut.join(', ')}.`}
              {withoutValue.length > 0 &&
                ` Left out are holdings without a close on ${period.from}: ${withoutValue.join(', ')}. If the broker gave no value either, the figures cover less.`}
            </p>
          )}
          <h2>Sector by sector</h2>
          <Table<Sector>
            fixed
            query={query}
            sections={[{ rows: sectors }]}
            total={total}
            empty=""
            columns={[
              { key: 'sector', title: 'Sector', get: (row) => row.name },
              { key: 'ours', title: 'Our share', format: 'share', get: (row) => row.ours },
              { key: 'theirs', title: "Index's share", format: 'share', get: (row) => row.theirs },
              { key: 'our-return', title: 'Our return', format: 'points', get: (row) => row.ourReturn },
              { key: 'their-return', title: "Index's return", format: 'points', get: (row) => row.theirReturn },
              { key: 'by-sector', title: 'By sector', format: 'points', phone: true, get: (row) => row.bySectors },
              { key: 'by-stocks', title: 'By stocks', format: 'points', phone: true, get: (row) => row.byStocks },
            ]}
          />
          <p>
            The index's shares are those of {result.day}, because older ones aren't kept. So they can differ from those
            at the start.
          </p>
          <h2>Stock by stock</h2>
          <Table<Stock>
            fixed
            query={query}
            sections={[{ rows: stocks }]}
            total={{ symbol: 'Total', share: 1, return: result.portfolio, points: result.difference }}
            empty=""
            columns={[
              { key: 'symbol', title: 'Symbol', get: (row) => row.symbol },
              { key: 'points', title: 'Points', format: 'points', get: (row) => row.points },
              { key: 'share', title: 'Share of the value', format: 'share', get: (row) => row.share },
              { key: 'return', title: 'Return', format: 'points', get: (row) => row.return },
            ]}
          />
          <p>
            A stock's points are its share of the value times its return less that of the index. They add up to the
            difference from the index.
          </p>
          {Math.abs(result.spyGap) > 0.005 && (
            <p>
              SPY did {(Math.abs(result.spyGap) * 100).toFixed(2)} points {result.spyGap > 0 ? 'better' : 'worse'} than
              the index worked out from its sectors. Against SPY, the difference would be that much{' '}
              {result.spyGap > 0 ? 'lower' : 'higher'}.
            </p>
          )}
        </>
      )}
    </>
  );
}
