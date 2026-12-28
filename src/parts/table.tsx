import { headers } from 'next/headers.js';

export type Figure = number | { value: null; reason: string };
type Format = keyof typeof writers;

export type Column<Row> = {
  id: string;
  title: string;
  meaning: string;
  phone?: boolean;
} & ({ format: 'text'; get: (row: Row) => string } | { format: Format; get: (row: Row) => Figure });

type Sort = { column: string; direction: 'asc' | 'desc' };
type Group<Row> = { id: string; title: string; figures: Row; rows: readonly Row[] };

type Props<Row> = {
  columns: readonly Column<Row>[];
  rowKey: (row: Row) => string;
  rows: readonly Row[];
  groups?: readonly Group<Row>[];
  total?: Row;
  address: string;
  sort?: Sort;
  folded?: readonly string[];
  nonce?: string;
};

function writer(options: Intl.NumberFormatOptions) {
  return new Intl.NumberFormat('en-US', { ...options, signDisplay: 'exceptZero' });
}

const writers = {
  dollars: writer({ style: 'currency', currency: 'USD' }),
  percent: writer({ style: 'percent', minimumFractionDigits: 1 }),
  times: writer({ minimumFractionDigits: 1, maximumFractionDigits: 1 }),
  number: writer({ maximumFractionDigits: 2 }),
};

export function figure(value: Figure, format: Format) {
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
  const text = writers[format].format(value);
  const sign = text.startsWith('+') ? 'gain' : text.startsWith('-') ? 'loss' : undefined;
  return (
    <span className={sign}>
      {text}
      {format === 'times' && '×'}
    </span>
  );
}

export function sorted<Row>(rows: readonly Row[], column: Column<Row>, direction: Sort['direction']) {
  return rows.toSorted((a, b) => {
    const left = column.get(a);
    const right = column.get(b);
    if (typeof left === 'object') return typeof right === 'object' ? 0 : 1;
    if (typeof right === 'object') return -1;
    const order =
      typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right));
    return direction === 'asc' ? order : -order;
  });
}

export async function Table<Row>({
  columns,
  rowKey,
  rows,
  groups = [],
  total,
  address,
  sort,
  folded = [],
  nonce,
}: Props<Row>) {
  // The proxy puts the same nonce on scripts and styles.
  nonce ??= (await headers()).get('content-security-policy')?.match(/'nonce-([^']+)'/)?.[1];
  const by = columns.find((column) => column.id === sort?.column);
  const phone = columns
    .slice(2)
    .filter((column) => column.phone)
    .slice(0, 2);

  function href(next: Sort | undefined, closed: readonly string[]) {
    const url = new URL(address, 'https://example.org');
    if (next) {
      url.searchParams.set('sort', next.column);
      url.searchParams.set('direction', next.direction);
    }
    url.searchParams.delete('fold');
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

  function extra(column: Column<Row>, index: number) {
    return columns.length > 4 && index >= 2 && !phone.includes(column) ? 'extra' : undefined;
  }

  function line(row: Row, heading?: React.ReactNode, scope: 'row' | 'rowgroup' = 'row') {
    return columns.map((column, index) => {
      const Cell = index === 0 ? 'th' : 'td';
      const hidden = extra(column, index);
      return (
        <Cell key={column.id} scope={index === 0 ? scope : undefined} className={hidden}>
          {columns.length > 4 && index === 0 && (
            <label className="expand">
              <input type="checkbox" aria-label="Show more columns" />
            </label>
          )}
          {hidden && <div className="name">{title(column)}</div>}
          {index === 0 && heading !== undefined
            ? heading
            : column.format === 'text'
              ? column.get(row)
              : figure(column.get(row), column.format)}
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
    <>
      <style nonce={nonce}>{styles}</style>
      <table className={columns.length > 4 ? 'metron wide' : 'metron'}>
        <thead>
          <tr>
            {columns.map((column, index) => (
              <th
                key={column.id}
                scope="col"
                className={extra(column, index)}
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
    </>
  );
}

const styles = `
.metron { width: 100%; table-layout: fixed; overflow-wrap: anywhere; }
.metron th, .metron td { text-align: right; vertical-align: top; }
.metron th:first-child { text-align: left; }
.metron [aria-sort="ascending"] a::after { content: " ↑"; }
.metron [aria-sort="descending"] a::after { content: " ↓"; }
.metron .gain { color: #176b35; }
.metron .loss { color: #ad2424; }
.metron .missing summary { cursor: help; list-style: none; }
.metron .expand, .metron .name { display: none; }
@media (max-width: 600px) {
  .metron.wide, .metron.wide > * { display: block; }
  .metron.wide tr {
    position: relative;
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
  .metron.wide .extra { display: none; }
  .metron.wide td[colspan] { grid-column: 1 / -1; }
  .metron.wide .expand { display: inline; }
  .metron.wide .expand::after { content: ""; position: absolute; inset: 0; cursor: pointer; }
  .metron.wide a, .metron.wide .missing { position: relative; }
  .metron.wide tr:has(input:checked) .extra { display: block; order: 1; grid-column: span 2; }
  .metron.wide .name { display: block; font-weight: bold; }
}
`;
