import { Table } from '../../parts/table.tsx';
import { type Brings, calculate, mostLeftOut, tradingDays } from './calculate.ts';
import type { RiskProps } from './feature.ts';

const percent = new Intl.NumberFormat('en-US', {
  style: 'percent',
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const number = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
  signDisplay: 'negative',
});

type Result = NonNullable<ReturnType<typeof calculate>['result']>;

function Figures({ result }: { result: Result }) {
  return (
    <>
      <dl className="metron-table">
        {(
          [
            [
              'Expected volatility of a year',
              result.volatility,
              'In about two of three years the return is this close to the usual one.',
            ],
            ['From the market and the styles', result.fromFactors, 'What these holdings share with many others.'],
            [
              'From single companies',
              result.ownRisk,
              'What only these companies bring. More companies make it smaller.',
            ],
            ['Tracking error', result.trackingError, 'The same for the difference from the S&P 500.'],
          ] as const
        ).map(([title, value, meaning]) => (
          <div key={title}>
            <dt>{title}</dt>
            <dd>{percent.format(value)}</dd>
            <dd>
              <small>{meaning}</small>
            </dd>
          </div>
        ))}
      </dl>
      <p>
        The two parts don't add up to the expected volatility. Their squares do: the square of the one and the square of
        the other are together the square of the whole.
      </p>
    </>
  );
}

function Exposures({ exposures }: Pick<Result, 'exposures'>) {
  const entries = Object.entries(exposures);
  const longest = Math.max(...entries.map(([, value]) => Math.abs(value))) || 1;
  return (
    <>
      <h2>Exposure to the market and to styles</h2>
      <p>
        An exposure of 1.00 to the market means that the holdings move by about 1% when the S&amp;P 500 moves by 1%. The
        exposure to a style says the same of the lead that its fund has over the S&amp;P 500. Below zero, they move the
        other way.
      </p>
      <table className="metron-table">
        <thead>
          <tr>
            <th scope="col">Market or style</th>
            <th scope="col">Exposure</th>
            <th scope="col">Below and above 0</th>
          </tr>
        </thead>
        <tbody className="plain">
          {entries.map(([name, value]) => (
            <tr key={name}>
              <th scope="row">{name}</th>
              <td>{number.format(value)}</td>
              <td>
                <svg
                  aria-hidden="true"
                  width="8rem"
                  height="1rem"
                  viewBox={`${-longest} 0 ${2 * longest} 1`}
                  preserveAspectRatio="none"
                >
                  <rect x={Math.min(0, value)} y="0.2" width={Math.abs(value)} height="0.6" fill="currentColor" />
                  <path d="M0 0v1" stroke="currentColor" vectorEffect="non-scaling-stroke" />
                </svg>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function Holdings({ rows, query }: { rows: Brings[] } & Pick<RiskProps, 'query'>) {
  return (
    <>
      <h2>Which holdings bring the risk</h2>
      <Table<Brings>
        fixed
        query={query}
        sections={[{ rows }]}
        total={null}
        empty=""
        columns={[
          { key: 'symbol', title: 'Symbol', get: (row) => row.symbol },
          { key: 'risk', title: 'Share of the risk', get: (row) => percent.format(row.ofRisk) },
          { key: 'value', title: 'Share of the value', phone: 'details', get: (row) => percent.format(row.ofValue) },
          { key: 'market', title: 'Exposure to the market', phone: 'details', get: (row) => number.format(row.market) },
        ]}
      />
      <p>
        The shares are those of the holdings that count here. The risk is the square of the expected volatility, so that
        its shares add up. One below zero makes the whole move less.
      </p>
    </>
  );
}

export default function Risk({ query, ...data }: RiskProps) {
  const { from, to, missing, withoutShares, stale, withoutValue, withoutPrices, leftOutShare, result, holdings } =
    calculate(data);
  // How much these change is unknown, so it may be a lot.
  const unknown = (
    <>
      {withoutShares.length > 0 && <p>Left out, because the shares are unknown: {withoutShares.join(', ')}.</p>}
      {stale.length > 0 && <p>The newest known shares are from before the last days of trading: {stale.join(', ')}.</p>}
      {withoutValue.length > 0 && <p>Left out, because the value is unknown: {withoutValue.join(', ')}.</p>}
    </>
  );
  if (!data.holdings.length) {
    return (
      <>
        <h1>Risk</h1>
        {unknown}
        <p>No holdings.</p>
      </>
    );
  }
  return (
    <>
      <h1>Risk</h1>
      {unknown}
      {missing.length > 0 && (
        <p>
          There are no figures, because these have no price on each of the last {tradingDays} trading days:{' '}
          {missing.join(', ')}.
        </p>
      )}
      {!missing.length && !result && <p>There are no figures, because no holding is left to measure.</p>}
      {result && leftOutShare > mostLeftOut && (
        <p>
          <strong>{percent.format(leftOutShare)} of the value of the holdings is not in these figures.</strong>
        </p>
      )}
      {result && <Figures result={result} />}
      {!missing.length && withoutPrices.length > 0 && (
        <p>
          Left out, because there is no price or exchange rate for each of the last {tradingDays} trading days:{' '}
          {withoutPrices.join(', ')}.
        </p>
      )}
      {result && <Exposures exposures={result.exposures} />}
      {result && <Holdings rows={holdings} query={query} />}
      {result && (
        <p>
          Measured with the daily returns in dollars from {from} to {to}, with dividends. It is as if the holdings had
          been the same all the time. Cash is not counted. The future can differ from the past.
        </p>
      )}
    </>
  );
}
