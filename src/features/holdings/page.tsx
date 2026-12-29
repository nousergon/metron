import { Table } from '../../parts/table.tsx';
import { calculate, type Row } from './calculate.ts';
import type { HoldingsProps } from './feature.ts';

export default function Holdings(props: HoldingsProps) {
  return (
    <>
      <h1>Holdings</h1>
      <Table<Row>
        {...calculate(props)}
        columns={[
          { title: 'Symbol', get: (row) => row.name },
          { title: 'Value', format: 'dollars', get: (row) => row.value },
          { title: 'Gain ($)', format: 'signed dollars', phone: true, get: (row) => row.gain },
          { title: 'Gain (%)', format: 'percent', phone: true, get: (row) => row.share },
          { title: 'Shares', format: 'number', get: (row) => row.shares },
          { title: 'Cost', format: 'dollars', get: (row) => row.cost },
        ]}
        empty="No holdings."
      />
    </>
  );
}
