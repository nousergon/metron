import Link from 'next/link';
import { accountQuery } from '../../parts/accounts.tsx';
import { Table } from '../../parts/table.tsx';
import { queryParams, selection } from '../../parts/table-address.ts';
import { day } from '../../parts/today.ts';
import { type Account, calculate } from './calculate.ts';
import type { AccountsProps } from './feature.ts';

export default function Accounts({ query, ...data }: AccountsProps) {
  const { sections, total, yearTitle } = calculate(data);
  return (
    <>
      <h1>Accounts</h1>
      <Table<Account>
        query={query}
        sections={sections}
        total={total}
        empty="No accounts."
        columns={[
          {
            key: 'account',
            title: 'Account',
            phone: 'details',
            get: ({ name, note }) => name + (note ? ` * (${note})` : ''),
            detail: (row) =>
              row !== total && (
                <Link
                  href={`/?${queryParams({ ...selection(query), ...accountQuery([row.name]) })}`}
                  aria-label={`View ${row.name}`}
                >
                  View{' '}
                </Link>
              ),
          },
          { key: 'together', title: 'Together', format: 'dollars', get: (row) => row.together },
          { key: day.key, title: day.title, format: day.format, phone: true, get: (row) => row.dayChange },
          { key: 'holdings', title: 'Holdings', format: 'dollars', get: (row) => row.value },
          { key: 'cost', title: 'Cost', format: 'dollars', get: (row) => row.cost },
          { key: 'gain', title: 'Gain', format: 'signed dollars', get: (row) => row.gain },
          { key: 'cash', title: 'Cash', format: 'dollars', get: (row) => row.cash },
          { key: 'year', title: yearTitle, format: 'percent', get: (row) => row.year },
          { key: 'twelve-months', title: 'Twelve months', format: 'percent', get: (row) => row.twelveMonths },
        ]}
      />
    </>
  );
}
