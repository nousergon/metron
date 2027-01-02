import type { Transaction } from '../../core/transactions.ts';
import { figure } from '../../parts/figures.ts';
import { Table } from '../../parts/table.tsx';
import { queryParams } from '../../parts/table-address.ts';
import type { OpenLotInDollars } from '../../tax/open-lots.ts';
import { calculate, type SoldInYear, transactionPage, type Year } from './calculate.ts';
import type { TaxProps } from './feature.ts';
import { IfSold } from './if-sold.tsx';

function money(value: number | undefined, currency: string, maximumFractionDigits = 2) {
  if (value === undefined) return '';
  const digits = { minimumFractionDigits: 2, maximumFractionDigits };
  return currency === 'USD'
    ? value.toLocaleString('en-US', { style: 'currency', currency, ...digits })
    : `${value.toLocaleString('en-US', digits)} ${currency}`;
}

/** A broker that gives a trade's price gives no amount. */
function amountOf(one: Transaction) {
  if (one.kind === 'split') return undefined;
  if (one.kind === 'transfer-in' || one.kind === 'transfer-out') return one.marketValue;
  if (one.amount !== undefined || !('quantity' in one) || !one.price) return one.amount;
  return one.quantity * one.price + (one.fees ?? 0) * (one.kind === 'sell' ? -1 : 1);
}

function Transactions({ transactions, query }: { transactions: Transaction[] } & Pick<TaxProps, 'query'>) {
  const { page, pages, rows } = transactionPage(transactions, query.page);
  function link(title: string, to: number) {
    const params = queryParams(query);
    params.set('page', String(to));
    return to >= 1 && to <= pages && <a href={`?${params}#transactions`}>{title}</a>;
  }
  return (
    <>
      <h2 id="transactions">Transactions</h2>
      <Table<Transaction>
        fixed
        query={query}
        sections={rows.length ? [{ rows }] : []}
        total={null}
        empty="No transactions."
        columns={[
          { key: 'day', title: 'Day', get: (one) => one.date },
          {
            key: 'kind',
            title: 'Kind',
            get: ({ kind }) => kind.charAt(0).toUpperCase() + kind.slice(1).replace('-', ' '),
          },
          { key: 'symbol', title: 'Symbol', phone: true, get: (one) => ('symbol' in one && one.symbol) || '' },
          { key: 'account', title: 'Account', get: (one) => one.account },
          {
            key: 'shares',
            title: 'Shares',
            format: 'number',
            get: (one) => ('quantity' in one ? one.quantity : undefined),
          },
          {
            key: 'price',
            title: 'Price',
            get: (one) => money(('price' in one && one.price) || undefined, one.currency, 10),
          },
          { key: 'amount', title: 'Amount', phone: true, get: (one) => money(amountOf(one), one.currency) },
          { key: 'fee', title: 'Fee', get: (one) => money('fees' in one ? one.fees : undefined, one.currency) },
          {
            key: 'received',
            title: 'Received',
            get: (one) => (one.kind === 'exchange' ? money(one.toAmount, one.toCurrency) : ''),
          },
        ]}
      />
      {pages > 1 && (
        <p>
          {link('Newer', page - 1)} Page {page} of {pages} {link('Older', page + 1)}
        </p>
      )}
    </>
  );
}

const yearTitle = ({ year, soFar }: Pick<Year, 'year' | 'soFar'>) => (soFar ? `${year} so far` : String(year));
const termOf = ({ term }: Pick<OpenLotInDollars, 'term'>) => (term === 'unknown' ? '—' : term);
const rounded = <p>Each figure is rounded by itself, so the cents may not add up.</p>;

function Sold({ sold, query }: { sold: SoldInYear[] } & Pick<TaxProps, 'query'>) {
  return (
    <>
      <h2>Sold lots</h2>
      {sold.map((one) => (
        <details key={one.year} open={one.soFar}>
          <summary>{yearTitle(one)}</summary>
          {one.unknown > 0 && (
            <p>
              The gain is unknown for {one.unknown} of {one.rows.length} {one.rows.length === 1 ? 'lot' : 'lots'}.
            </p>
          )}
          <Table<SoldInYear['rows'][number]>
            fixed
            query={query}
            sections={[{ rows: one.rows }]}
            total={null}
            empty=""
            columns={[
              { key: 'symbol', title: 'Symbol', get: (lot) => lot.symbol },
              { key: 'sold', title: 'Sold on', get: (lot) => lot.closed },
              { key: 'acquired', title: 'Bought on', get: (lot) => lot.acquired ?? '—' },
              { key: 'shares', title: 'Shares', format: 'number', get: (lot) => lot.quantity },
              {
                key: 'proceeds',
                title: 'Proceeds',
                format: 'dollars',
                get: (lot) => figure(lot.proceeds, 'Exchange rate unavailable.'),
              },
              {
                key: 'cost',
                title: 'Cost',
                format: 'dollars',
                get: (lot) => figure(lot.cost, 'Cost or exchange rate unavailable.'),
              },
              {
                key: 'gain',
                title: 'Gain',
                format: 'signed dollars',
                phone: true,
                get: (lot) => figure(lot.gain, 'Cost or proceeds unavailable.'),
              },
              { key: 'term', title: 'Term', get: termOf },
            ]}
          />
        </details>
      ))}
      {sold.length ? rounded : <p>No sold lots.</p>}
    </>
  );
}

export default function Tax({ query, ...data }: TaxProps) {
  const { today, positions, withoutLots, years, sold, leftOut, transactions, open, incomplete } = calculate(data);
  const omitted = open.withoutCost + open.withoutPrice + open.withoutRate;
  const gains = [
    { name: 'Total', gain: open.total },
    { name: 'Short-term', gain: open.shortTerm },
    { name: 'Long-term', gain: open.longTerm },
    { name: 'Losses', gain: open.losses },
  ];
  const [first, ...others] = positions;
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
        empty={!transactions.length ? 'No transactions.' : 'No income in the recorded transactions.'}
        columns={[
          { key: 'year', title: 'Year', get: yearTitle },
          { key: 'short', title: 'Short-term gains', format: 'signed dollars', get: (row) => row.shortTerm },
          { key: 'long', title: 'Long-term gains', format: 'signed dollars', phone: true, get: (row) => row.longTerm },
          { key: 'dividends', title: 'Dividends', format: 'dollars', get: (row) => row.dividends },
          { key: 'interest', title: 'Interest', format: 'dollars', get: (row) => row.interest },
          {
            key: 'distributions',
            title: 'From retirement accounts',
            format: 'dollars',
            get: (row) => row.distributions,
          },
          { key: 'total', title: 'Total', format: 'dollars', phone: true, get: (row) => row.total },
        ]}
      />
      {years.some((row) => row.distributions > 0) && (
        <p>
          Money taken from tax-deferred retirement accounts counts as income. It is that of all of them, whichever
          accounts are chosen.
        </p>
      )}
      <p>
        A loss may not count if the same share was bought again within 30 days (a wash sale). That is not worked out
        here. The tax form of your broker decides.
      </p>
      <Sold sold={sold} query={query} />
      <h2>Open gains</h2>
      {incomplete.length > 0 && (
        <p>
          Incomplete transaction history for{' '}
          {incomplete.map(({ symbol, account }) => `${symbol} (${account})`).join(', ')}.
        </p>
      )}
      {omitted > 0 && (
        <p>
          Left out of the totals: {omitted} {omitted === 1 ? 'lot' : 'lots'}. Missing cost: {open.withoutCost}. Missing
          price: {open.withoutPrice}. Missing exchange rate: {open.withoutRate}.
        </p>
      )}
      <Table
        fixed
        query={query}
        sections={open.lots.length > omitted ? [{ rows: gains }] : []}
        total={null}
        empty="No open gains could be calculated."
        columns={[
          { key: 'name', title: 'Category', get: (row) => row.name },
          { key: 'gain', title: 'Amount', format: 'signed dollars', get: (row) => row.gain },
        ]}
      />
      <h2>Open lots</h2>
      <Table<OpenLotInDollars>
        fixed
        query={query}
        sections={open.lots.length ? [{ rows: open.lots }] : []}
        total={null}
        empty="No open lots."
        columns={[
          { key: 'symbol', title: 'Symbol', get: (lot) => lot.symbol },
          { key: 'term', title: 'Term', get: termOf },
          { key: 'acquired', title: 'Bought on', get: (lot) => lot.acquired ?? '—' },
          { key: 'shares', title: 'Shares', format: 'number', get: (lot) => lot.quantity },
          {
            key: 'cost',
            title: 'Cost',
            format: 'dollars',
            get: (lot) => figure(lot.cost, 'Cost or exchange rate unavailable.'),
          },
          {
            key: 'value',
            title: 'Value',
            format: 'dollars',
            get: (lot) => figure(lot.value, 'Price or exchange rate unavailable.'),
          },
          {
            key: 'gain',
            title: 'Gain',
            format: 'signed dollars',
            phone: true,
            get: (lot) => figure(lot.gain, 'Cost or value unavailable.'),
          },
        ]}
      />
      {rounded}
      <h2>What if I sold this?</h2>
      {first ? <IfSold positions={[first, ...others]} day={today} /> : <p>No lots to sell.</p>}
      {withoutLots.length > 0 && (
        <p>
          Not in the list, because nobody can be sure of their lots:{' '}
          {withoutLots.map(({ account, symbol }) => `${symbol} in ${account}`).join(', ')}.
        </p>
      )}
      <Transactions transactions={transactions} query={query} />
    </>
  );
}
