import { figure } from '../../parts/figures.ts';
import { Table } from '../../parts/table.tsx';
import { calculate, type SoldLots, type Year } from './calculate.ts';
import type { TaxProps } from './feature.ts';

const terms = { long: 'Long-term', short: 'Short-term', unknown: 'Not known' };
const unknownLot = 'The cost or an exchange rate is unknown.';
const yearTitle = (year: number | string, soFar: boolean) => (soFar ? `${year} so far` : String(year));

function Sold({ sold, query }: { sold: SoldLots[] } & Pick<TaxProps, 'query'>) {
  return (
    <>
      <h2>Sold lots</h2>
      {!sold.length && <p>No sold lots.</p>}
      {sold.map(({ year, soFar, rows, unknown }) => (
        <details key={year} open={soFar}>
          <summary>{yearTitle(year, soFar)}</summary>
          {unknown > 0 && (
            <p>
              Sold lots whose gain is unknown: {unknown} of {rows.length}.
            </p>
          )}
          <Table<SoldLots['rows'][number]>
            fixed
            query={query}
            sections={[{ rows }]}
            total={null}
            empty=""
            columns={[
              { key: 'symbol', title: 'Symbol', get: (lot) => lot.symbol },
              { key: 'sold', title: 'Sold', get: (lot) => lot.closed },
              { key: 'acquired', title: 'Bought', get: (lot) => lot.acquired ?? 'Not known' },
              { key: 'account', title: 'Account', get: (lot) => lot.account },
              { key: 'shares', title: 'Shares', format: 'number', get: (lot) => lot.quantity },
              {
                key: 'proceeds',
                title: 'Proceeds',
                format: 'exact dollars',
                get: (lot) => figure(lot.proceeds, unknownLot),
              },
              { key: 'cost', title: 'Cost', format: 'exact dollars', get: (lot) => figure(lot.cost, unknownLot) },
              {
                key: 'gain',
                title: 'Gain',
                format: 'signed exact dollars',
                phone: true,
                get: (lot) => figure(lot.gain, unknownLot),
              },
              { key: 'term', title: 'Term', get: (lot) => terms[lot.term] },
            ]}
          />
        </details>
      ))}
    </>
  );
}

export default function Tax({ query, ...data }: TaxProps) {
  const { years, leftOut, withoutTransactions, sold } = calculate(data);
  return (
    <>
      <h1>Tax</h1>
      <h2>Income by year</h2>
      {leftOut > 0 && (
        <p>
          These figures are incomplete. Left out because the cost, the day or the exchange rate is unknown: {leftOut}{' '}
          {leftOut === 1 ? 'sale or payment' : 'sales or payments'}. A sale from several lots counts once for each.
        </p>
      )}
      <Table<Year>
        fixed
        query={query}
        sections={years.length ? [{ rows: years }] : []}
        total={null}
        empty={withoutTransactions ? 'No transactions.' : 'No income in the recorded transactions.'}
        columns={[
          { key: 'year', title: 'Year', get: ({ year, soFar }) => yearTitle(year, soFar) },
          { key: 'short', title: 'Short-term gains', format: 'signed dollars', get: (row) => row.shortTerm },
          { key: 'long', title: 'Long-term gains', format: 'signed dollars', phone: true, get: (row) => row.longTerm },
          { key: 'dividends', title: 'Dividends', format: 'dollars', get: (row) => row.dividends },
          { key: 'interest', title: 'Interest', format: 'dollars', get: (row) => row.interest },
          { key: 'total', title: 'Total', format: 'dollars', phone: true, get: (row) => row.total },
        ]}
      />
      <p>
        A loss may not count if the same share was bought again within 30 days (a wash sale). That is not worked out
        here. The tax form of your broker decides.
      </p>
      <Sold sold={sold} query={query} />
    </>
  );
}
