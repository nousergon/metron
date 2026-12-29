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
          { title: 'Gain ($)', format: 'signed dollars', get: (row) => row.gain },
          { title: 'Gain (%)', format: 'percent', get: (row) => row.share },
        ]}
        empty="No holdings."
      />
    </>
  );
}
