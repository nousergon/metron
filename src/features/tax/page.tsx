import type { Transaction } from '../../core/transactions.ts';
import { Table } from '../../parts/table.tsx';
import { queryParams } from '../../parts/table-address.ts';
import { calculate, transactionPage, type Year } from './calculate.ts';
import type { TaxProps } from './feature.ts';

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

export default function Tax({ query, ...data }: TaxProps) {
  const { years, leftOut, transactions } = calculate(data);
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
          { key: 'year', title: 'Year', get: ({ year, soFar }) => (soFar ? `${year} so far` : String(year)) },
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
      <Transactions transactions={transactions} query={query} />
    </>
  );
}
