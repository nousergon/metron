import { Table } from '../../parts/table.tsx';
import type { calculate } from './calculate.ts';
import type { PerformanceProps } from './feature.ts';

type Result = ReturnType<typeof calculate>['why'];
type Name = NonNullable<Result['names']>[number];
type Row = Pick<Name, 'symbol' | 'difference'> & Partial<Name>;

const points = (share: number) => (Math.abs(share) * 100).toFixed(2);
const percent = (share: number | undefined) => (share === undefined ? '' : `${points(share)}%`);
const sign = (share: number) => (points(share) === '0.00' ? '' : share < 0 ? '-' : '+');

export function Why({ result, query }: { result: Result } & Pick<PerformanceProps, 'query'>) {
  if (result.missing !== undefined) {
    return (
      <>
        <h2>Why</h2>
        <p>{result.missing}</p>
      </>
    );
  }
  const { day, difference, names, others, addsUp, withoutReturn } = result;
  const size = `${points(difference)} points ${difference < 0 ? 'less than' : 'more than'}`;
  const rows: Row[] = [...names, { symbol: 'All others', difference: others }];
  return (
    <>
      <h2>Why</h2>
      <p>
        On {day} the portfolio did {sign(difference) ? size : 'the same as'} the S&amp;P 500. Here the return of the
        index is without dividends, as those of its members are.
      </p>
      {addsUp ? (
        <Table<Row>
          fixed
          query={query}
          sections={[{ rows }]}
          total={null}
          empty=""
          columns={[
            { key: 'name', title: 'Name', get: (row) => row.symbol },
            { key: 'return', title: 'Return', format: 'percent', get: (row) => row.return ?? undefined },
            { key: 'held', title: 'We held', get: (row) => row.held ?? '' },
            { key: 'ours', title: 'Our weight', get: (row) => percent(row.ourWeight) },
            { key: 'index', title: 'Index weight', get: (row) => percent(row.indexWeight) },
            {
              key: 'effect',
              title: 'Effect in points',
              phone: true,
              get: (row) => sign(row.difference) + points(row.difference),
            },
          ]}
        />
      ) : (
        <p>The names do not explain this difference, so they are not shown.</p>
      )}
      {withoutReturn > 0 && <p>Names without a return on that day: {withoutReturn}.</p>}
      {addsUp && <p>“All others” also has what the purchases, sales, costs and dividends of the day brought.</p>}
    </>
  );
}
