import { Table } from '../../parts/table.tsx';
import { calculate, type Year } from './calculate.ts';
import type { TaxProps } from './feature.ts';

export default function Tax({ query, ...data }: TaxProps) {
  const { years, leftOut, withoutTransactions } = calculate(data);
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
          { key: 'year', title: 'Year', get: ({ year, soFar }) => (soFar ? `${year} so far` : String(year)) },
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
    </>
  );
}
