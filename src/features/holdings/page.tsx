import { Table } from '../../parts/table.tsx';
import { calculate, type Row } from './calculate.ts';
import type { HoldingsProps } from './feature.ts';

export default function Holdings({ query, ...data }: HoldingsProps) {
  return (
    <>
      <h1>Holdings</h1>
      <Table<Row>
        {...calculate(data)}
        query={query}
        pinLast
        columns={[
          { key: 'symbol', title: 'Symbol', get: (row) => row.name },
          { key: 'value', title: 'Value', format: 'dollars', get: (row) => row.value },
          { key: 'gain', title: 'Gain ($)', format: 'signed dollars', phone: true, get: (row) => row.gain },
          { key: 'gain-percent', title: 'Gain (%)', format: 'percent', phone: true, get: (row) => row.share },
          { key: 'shares', title: 'Shares', format: 'number', get: (row) => row.shares },
          { key: 'cost', title: 'Cost', format: 'dollars', get: (row) => row.cost },
        ]}
        empty="No holdings."
      />
    </>
  );
}
