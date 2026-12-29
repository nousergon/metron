import type { ReactNode } from 'react';
import './table.css';

export type Figure = number | { value: null; reason: string };
export type Format = 'dollars' | 'percent' | 'times' | 'number';

export type Column<Row> = {
  id: string;
  title: string;
  meaning: string;
  phone?: boolean;
  /** A gain or loss: its written sign and colour follow the rounded figure. */
  signed?: boolean;
} & ({ format: 'text'; get: (row: Row) => string } | { format: Format; get: (row: Row) => Figure });

export type Sort = { column: string; direction: 'asc' | 'desc' };
export type Group<Row> = { id: string; title: string; figures: Row; rows: readonly Row[] };

type Props<Row> = {
  columns: readonly Column<Row>[];
  rowKey: (row: Row) => string;
  rows: readonly Row[];
  groups?: readonly Group<Row>[];
  total?: Row;
  address: string;
  sort?: Sort;
  folded?: readonly string[];
};

const formats = {
  dollars: { style: 'currency', currency: 'USD' },
  percent: { style: 'percent', minimumFractionDigits: 1 },
  times: { minimumFractionDigits: 1, maximumFractionDigits: 1 },
  number: { maximumFractionDigits: 2 },
} satisfies Record<Format, Intl.NumberFormatOptions>;

const writers = Object.fromEntries(
  Object.entries(formats).map(([format, options]) => [
    format,
    {
      plain: new Intl.NumberFormat('en-US', { ...options, signDisplay: 'negative' }),
      signed: new Intl.NumberFormat('en-US', { ...options, signDisplay: 'exceptZero' }),
    },
  ]),
) as Record<Format, { plain: Intl.NumberFormat; signed: Intl.NumberFormat }>;

/** Writes every figure the same way. A missing figure is a dash with its reason, never zero. */
export function figure(value: Figure, format: Format, signed = false) {
  if (typeof value !== 'number') {
    return (
      <details className="missing">
        <summary title={value.reason} aria-label={value.reason}>
          —
        </summary>
        {value.reason}
      </details>
    );
  }
  if (!Number.isFinite(value)) throw new RangeError('Invalid table figure');
  const pair = writers[format];
  const text = (signed ? pair.signed : pair.plain).format(value);
  const written = format === 'times' ? `${text}×` : text;
  const tone = signed ? (text.startsWith('+') ? 'gain' : text.startsWith('-') ? 'loss' : undefined) : undefined;
  return <span className={tone}>{written}</span>;
}

/** Sorts known figures first and unknown ones last, whichever way the column is sorted. */
export function sorted<Row>(rows: readonly Row[], column: Column<Row>, direction: Sort['direction']): Row[] {
  return rows.toSorted((a, b) => {
    const left = column.get(a);
    const right = column.get(b);
    const leftUnknown = typeof left === 'object';
    const rightUnknown = typeof right === 'object';
    if (leftUnknown || rightUnknown) return leftUnknown === rightUnknown ? 0 : leftUnknown ? 1 : -1;
    const order =
      typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right));
    return direction === 'asc' ? order : -order;
  });
}

export function Table<Row>({ columns, rowKey, rows, groups = [], total, address, sort, folded = [] }: Props<Row>) {
  const by = columns.find((column) => column.id === sort?.column);
  const wide = columns.length > 4;
  const phone = columns
    .slice(2)
    .filter((column) => column.phone)
    .slice(0, 2);

  function href(next: Sort | undefined, closed: readonly string[]) {
    const url = new URL(address, 'https://example.org');
    url.searchParams.delete('sort');
    url.searchParams.delete('direction');
    url.searchParams.delete('fold');
    if (next) {
      url.searchParams.set('sort', next.column);
      url.searchParams.set('direction', next.direction);
    }
    for (const id of closed) url.searchParams.append('fold', id);
    return url.pathname + url.search + url.hash;
  }

  function title(column: Column<Row>) {
    const direction = by === column && sort?.direction === 'asc' ? 'desc' : 'asc';
    return (
      <a title={column.meaning} href={href({ column: column.id, direction }, folded)}>
        {column.title}
      </a>
    );
  }

  function hidden(column: Column<Row>, index: number) {
    return wide && index >= 2 && !phone.includes(column);
  }

  function value(column: Column<Row>, row: Row) {
    return column.format === 'text' ? column.get(row) : figure(column.get(row), column.format, column.signed === true);
  }

  function line(row: Row, heading?: ReactNode, scope: 'row' | 'rowgroup' = 'row') {
    return columns.map((column, index) => {
      const Cell = index === 0 ? 'th' : 'td';
      return (
        <Cell
          key={column.id}
          scope={index === 0 ? scope : undefined}
          className={hidden(column, index) ? 'extra' : undefined}
        >
          {wide && index === 0 && (
            <label className="expand">
              <input type="checkbox" aria-label="Show more columns" />
            </label>
          )}
          {hidden(column, index) && <span className="name">{title(column)}</span>}
          {index === 0 && heading !== undefined ? heading : value(column, row)}
        </Cell>
      );
    });
  }

  function body(items: readonly Row[]) {
    const ordered = by && sort ? sorted(items, by, sort.direction) : items;
    return ordered.map((row) => <tr key={rowKey(row)}>{line(row)}</tr>);
  }

  const empty = !rows.length && !groups.some((group) => group.rows.length);
  return (
    <table className={wide ? 'metron-table wide' : 'metron-table'}>
      <thead>
        <tr>
          {columns.map((column, index) => (
            <th
              key={column.id}
              scope="col"
              className={hidden(column, index) ? 'extra' : undefined}
              aria-sort={column === by ? (sort?.direction === 'asc' ? 'ascending' : 'descending') : undefined}
            >
              {title(column)}
            </th>
          ))}
        </tr>
      </thead>
      {empty ? (
        <tbody>
          <tr>
            <td colSpan={columns.length}>Nothing to show.</td>
          </tr>
        </tbody>
      ) : (
        <>
          <tbody>{body(rows)}</tbody>
          {groups.map((group) => {
            const closed = folded.includes(group.id);
            const next = closed ? folded.filter((id) => id !== group.id) : [...folded, group.id];
            return (
              <tbody key={group.id}>
                <tr>
                  {line(
                    group.figures,
                    <a href={href(sort, next)} aria-expanded={!closed}>
                      {group.title}
                    </a>,
                    'rowgroup',
                  )}
                </tr>
                {!closed && body(group.rows)}
              </tbody>
            );
          })}
          {total !== undefined && (
            <tfoot>
              <tr>{line(total, 'Total')}</tr>
            </tfoot>
          )}
        </>
      )}
    </table>
  );
}
