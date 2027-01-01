import { Table } from '../../parts/table.tsx';
import { day } from '../../parts/today.ts';
import { type Account, calculate } from './calculate.ts';
import type { AccountsProps } from './feature.ts';

export default function Accounts({ query, ...data }: AccountsProps) {
  const { accounts, total, yearTitle } = calculate(data);
  return (
    <>
      <h1>Accounts</h1>
      <Table<Account>
        query={query}
        sections={accounts.length ? [{ rows: accounts }] : []}
        total={total}
        empty="No accounts."
        columns={[
          { key: 'account', title: 'Account', get: ({ name, note }) => name + (note ? ` * (${note})` : '') },
          { key: 'together', title: 'Together', format: 'dollars', get: (row) => row.together },
          { key: day.key, title: day.title, format: day.format, phone: true, get: (row) => row.dayChange },
          { key: 'tax', title: 'Taxed', get: (row) => row.tax },
          { key: 'holdings', title: 'Holdings', format: 'dollars', get: (row) => row.value },
          { key: 'cash', title: 'Cash', format: 'dollars', get: (row) => row.cash },
          { key: 'year', title: yearTitle, format: 'percent', get: (row) => row.year },
          { key: 'twelve-months', title: 'Twelve months', format: 'percent', get: (row) => row.twelveMonths },
        ]}
      />
    </>
  );
}
