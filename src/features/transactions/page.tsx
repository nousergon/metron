import type { Transaction } from '../../core/transactions.ts';
import { marketDate } from '../../parts/positions.ts';
import { Table } from '../../parts/table.tsx';
import { queryParams } from '../../parts/table-address.ts';
import { transactionPage } from './calculate.ts';
import type { TransactionsProps } from './feature.ts';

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

function amount(one: Transaction) {
  const value = amountOf(one);
  if (value === undefined && (one.kind === 'transfer-in' || one.kind === 'transfer-out'))
    return { reason: 'The broker gave no value for this transfer.' };
  return money(value, one.currency);
}

export default function Transactions({ market, portfolio, query }: TransactionsProps) {
  const today = marketDate.format(new Date(market.now));
  const transactions = portfolio.transactions.filter(({ date }) => date <= today);
  const { page, pages, rows } = transactionPage(transactions, query.page);
  function link(title: string, to: number) {
    const params = queryParams(query);
    params.set('page', String(to));
    return to >= 1 && to <= pages && <a href={`?${params}#transactions`}>{title}</a>;
  }
  return (
    <>
      <h1 id="transactions">Transactions</h1>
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
          { key: 'amount', title: 'Amount', phone: true, get: amount },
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
