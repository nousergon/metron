import { Chart } from '../../parts/chart.tsx';
import { type Column, type Figure, type Sort, Table } from '../../parts/table.tsx';
import type { Props } from '../types.ts';

const DAYS = 90;

type Holding = Props<'holdings'>['holdings'][number];

function figure(value: number | null, reason: string): Figure {
  return value === null ? { value: null, reason } : value;
}

const COLUMNS: readonly Column<Holding>[] = [
  {
    id: 'account',
    title: 'Account',
    meaning: 'The account that holds the position.',
    format: 'text',
    get: (one) => one.account,
  },
  {
    id: 'symbol',
    title: 'Symbol',
    meaning: 'The ticker of the position.',
    format: 'text',
    get: (one) => one.symbol,
  },
  {
    id: 'kind',
    title: 'Kind',
    meaning: 'The kind of security.',
    format: 'text',
    get: (one) => one.kind,
  },
  {
    id: 'quantity',
    title: 'Quantity',
    meaning: 'Shares held.',
    format: 'number',
    phone: true,
    get: (one) => one.quantity,
  },
  {
    id: 'cost',
    title: 'Cost',
    meaning: 'Total cost in the holding currency.',
    format: 'number',
    phone: true,
    get: (one) => figure(one.cost, 'Cost unknown'),
  },
  {
    id: 'currency',
    title: 'Currency',
    meaning: 'Currency of the holding and its cost.',
    format: 'text',
    get: (one) => one.currency,
  },
];

function first(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : value?.[0];
}

function list(value: string | readonly string[] | undefined): string[] {
  return typeof value === 'string' ? [value] : value ? [...value] : [];
}

export default function About({ holdings, history, query = {} }: Props<'holdings' | 'history'>) {
  const accounts = new Set(holdings.map((one) => one.account));
  const column = COLUMNS.find((one) => one.id === first(query.sort));
  const sort: Sort | undefined = column
    ? { column: column.id, direction: first(query.direction) === 'desc' ? 'desc' : 'asc' }
    : undefined;
  const folded = list(query.fold);
  return (
    <>
      <h1>About Metron</h1>
      <p>
        Metron shows what you own and how your portfolio changes over time. It reads your accounts without placing
        trades or giving advice.
      </p>
      <p>
        {accounts.size} accounts and {holdings.length} holdings
      </p>
      <Table
        columns={COLUMNS}
        rowKey={(one) => JSON.stringify([one.account, one.symbol])}
        rows={holdings}
        address="/about"
        {...(sort ? { sort } : {})}
        folded={folded}
      />
      <Chart
        title={`Sample account values (last ${DAYS} days)`}
        format="dollars"
        lines={Object.entries(history.accounts).map(([name, evenings]) => ({
          name,
          points: evenings.slice(-DAYS).map(({ day, cash, holdings }) => ({
            day,
            value: cash === null ? null : cash + holdings,
          })),
        }))}
      />
    </>
  );
}
