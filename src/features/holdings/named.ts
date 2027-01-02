import { named as line } from '../../parts/named.ts';
import type { Data } from '../types.ts';
import { calculate, type Row } from './calculate.ts';
import { stockGroups } from './groups/list.ts';

function both(row: Row, subject: string | null) {
  return [
    line('value', subject, row.value),
    line('cost', subject, row.cost),
    line('gain', subject, row.gain),
    line('change.day', subject, row.dayChange),
  ];
}

/** The columns about the stock itself, such as `trading.rsi`. One that the row lacks is an empty cell on the page. */
function ofStock(row: Row) {
  return stockGroups.flatMap((group) =>
    group.columns.flatMap(({ key, get }) => {
      const figure = get(row);
      return figure === undefined ? [] : [line(`${group.name}.${key}`.toLowerCase(), row.name, figure)];
    }),
  );
}

export default function named(
  data: Pick<Data, 'holdings' | 'market' | 'history' | 'freshness'>,
  account: string | null,
) {
  const { sections, total, returns } = calculate(data);
  // A holding belongs to its account. Cash, and shares that are not known, have no price.
  const holdings =
    account === null ? [] : sections.flatMap(({ rows }) => rows).filter((row) => row.price !== undefined);
  return [
    ...both(total, null),
    line('cash', null, total.cash),
    ...returns.flatMap(({ span, account, alone }) => [
      line(`return.${span}`, null, account),
      ...(alone === null ? [] : [line(`return.holdings.${span}`, null, alone)]),
    ]),
    ...holdings.flatMap((row) => [
      line('shares', row.name, row.shares),
      line('price', row.name, row.price),
      ...both(row, row.name),
      ...ofStock(row),
    ]),
  ];
}
