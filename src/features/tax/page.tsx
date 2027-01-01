import { figure } from '../../parts/figures.ts';
import { Table, writeFigure } from '../../parts/table.tsx';
import { calculate, type OpenLot, type Year } from './calculate.ts';
import type { TaxProps } from './feature.ts';

const terms = { long: 'Long-term', short: 'Short-term', unknown: 'Not known' };
const unknownLot = 'The cost, the price or an exchange rate is unknown.';

function Open({
  open,
  unmatched,
  query,
}: Pick<ReturnType<typeof calculate>, 'open' | 'unmatched'> & Pick<TaxProps, 'query'>) {
  const { lots, gains, leftOut, withoutDay } = open;
  const figures = [
    ['Open gains', gains.total],
    ['Short-term', gains.shortTerm],
    ['Long-term', gains.longTerm],
    ['Losses among them', gains.losses],
  ] as const;
  return (
    <>
      <h2>Open gains</h2>
      <dl className="metron-table">
        {figures.map(([title, value]) => (
          <div key={title}>
            <dt>{title}</dt>
            <dd>{writeFigure(value, 'signed dollars')}</dd>
          </div>
        ))}
      </dl>
      {leftOut > 0 && (
        <p>
          Lots left out of these figures because their cost, price or exchange rate is unknown: {leftOut} of{' '}
          {lots.length}.
        </p>
      )}
      {withoutDay && <p>A lot whose day of purchase is unknown counts as short-term.</p>}
      {unmatched.length > 0 && (
        <p>The lots are not the shares held, so a purchase or sale is missing: {unmatched.join(', ')}.</p>
      )}
      <h2>Open lots</h2>
      <Table<OpenLot>
        fixed
        query={query}
        sections={lots.length ? [{ rows: lots }] : []}
        total={null}
        empty="No open lots."
        columns={[
          { key: 'symbol', title: 'Symbol', get: (lot) => lot.symbol },
          { key: 'term', title: 'Term', get: (lot) => terms[lot.term] },
          { key: 'acquired', title: 'Bought', get: (lot) => lot.acquired ?? 'Not known' },
          { key: 'account', title: 'Account', get: (lot) => lot.account },
          { key: 'shares', title: 'Shares', format: 'number', get: (lot) => lot.quantity },
          { key: 'cost', title: 'Cost', format: 'dollars', get: (lot) => figure(lot.cost, unknownLot) },
          { key: 'value', title: 'Value', format: 'dollars', get: (lot) => figure(lot.value, unknownLot) },
          {
            key: 'gain',
            title: 'Gain',
            format: 'signed dollars',
            phone: true,
            get: (lot) => figure(lot.gain, unknownLot),
          },
        ]}
      />
    </>
  );
}

export default function Tax({ query, ...data }: TaxProps) {
  const { years, leftOut, withoutTransactions, open, unmatched } = calculate(data);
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
      <Open open={open} unmatched={unmatched} query={query} />
    </>
  );
}
