import { Fragment, useId } from 'react';
import { type Query, readTableAddress, writeTableAddress } from './table-address.ts';
import './table.css';

export type Figure = number | { value: number | null; reason: string };

type Format = keyof typeof formats;
type Column = { key: string; title: string };
type LabelColumn<Row> = Column & { get: (row: Row) => string; sectionKey?: (row: Row) => string };
type FigureColumn<Row> = Column & { format: Format; phone?: boolean; get: (row: Row) => Figure | undefined };

type Props<Row> = {
  query: Query;
  pinLast?: boolean; // Keep the last row of each section out of the sort.
  columns: readonly [LabelColumn<Row>, ...FigureColumn<Row>[]];
  sections: readonly { heading: Row; rows: readonly Row[] }[];
  total: Row | null;
  empty: string;
};

const dollars = { style: 'currency', currency: 'USD' } as const;
const formats = {
  number: new Intl.NumberFormat('en-US', { maximumFractionDigits: 20 }),
  dollars: new Intl.NumberFormat('en-US', { ...dollars, signDisplay: 'negative' }),
  'signed dollars': new Intl.NumberFormat('en-US', { ...dollars, signDisplay: 'exceptZero' }),
  percent: new Intl.NumberFormat('en-US', {
    style: 'percent',
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
    signDisplay: 'exceptZero',
  }),
};

function figureValue(figure: Figure | undefined) {
  const value = typeof figure === 'number' ? figure : (figure?.value ?? null);
  return Number.isFinite(value) ? value : null;
}

export function writeFigure(figure: Figure | undefined, format: Format) {
  if (figure === undefined) return null;
  const value = figureValue(figure);
  const parts = value === null ? [] : formats[format].formatToParts(value);
  const sign = parts.find((part) => part.type === 'minusSign' || part.type === 'plusSign')?.type;
  const signed = format === 'signed dollars' || format === 'percent';
  const colour = !signed ? undefined : sign === 'minusSign' ? 'loss' : sign === 'plusSign' ? 'gain' : undefined;
  const text = value === null ? '—' : parts.map((part) => part.value).join('');
  const written = <span className={colour}>{text}</span>;
  if (typeof figure === 'number') return written;
  return (
    <details>
      <summary aria-label={`${text}: ${value === null ? 'unavailable' : 'partial sum'}`}>
        {written}
        {value !== null && '*'}
      </summary>
      {figure.reason}
    </details>
  );
}

const phoneLimit = 4;

export function Table<Row>({ columns, sections, total, empty, query, pinLast }: Props<Row>) {
  const id = useId();
  const [label, ...figures] = columns;
  const { sort, folded } = readTableAddress(query);
  const sorted = sort && columns.find(({ key }) => key === sort.column);

  function order(rows: readonly Row[]) {
    if (!sorted || !sort) return rows;
    const direction = sort.direction === 'asc' ? 1 : -1;
    const sortable = pinLast ? rows.slice(0, -1) : rows;
    const ordered = sortable.toSorted((a, b) => {
      if (!('format' in sorted)) return direction * sorted.get(a).localeCompare(sorted.get(b), 'en-US');
      const first = figureValue(sorted.get(a));
      const second = figureValue(sorted.get(b));
      if (first === null) return second === null ? 0 : 1;
      if (second === null) return -1;
      return direction * (first - second);
    });
    return pinLast ? ordered.concat(rows.slice(-1)) : ordered;
  }

  function sortLink({ key, title }: Column) {
    const active = sort?.column === key ? sort.direction : undefined;
    const href = writeTableAddress(query, { sort: { column: key, direction: active === 'asc' ? 'desc' : 'asc' } });
    return (
      <a href={href}>
        {title}
        {active && <span aria-hidden="true"> {active === 'asc' ? '↑' : '↓'}</span>}
      </a>
    );
  }

  const columnCount = columns.length;
  let phoneCount = 1;
  const fields = figures.map((column, index) => {
    const shown = columnCount <= phoneLimit || index === 0 || (column.phone && phoneCount < phoneLimit);
    if (shown) phoneCount++;
    return { ...column, className: shown ? undefined : 'wide-only' };
  });

  const sectionKey = label.sectionKey ?? label.get;
  let disclosures = 0;
  function line(row: Row, expanded?: boolean) {
    const name = label.get(row);
    const cells = fields.map((column) => ({
      ...column,
      written: writeFigure(column.get(row), column.format),
    }));
    const more = cells.filter(({ className, written }) => className && written !== null);
    const panel = more.length ? `${id}-${++disclosures}` : undefined;
    const fold = expanded === undefined ? undefined : writeTableAddress(query, { section: sectionKey(row) });
    return (
      <Fragment key={name}>
        <tr>
          <th scope={fold ? 'rowgroup' : 'row'}>
            {panel && (
              <details className="phone-only row-toggle">
                <summary aria-controls={panel}>{name}</summary>
              </details>
            )}
            {fold ? (
              <a href={fold} aria-expanded={expanded} className={panel ? 'wide-only' : undefined}>
                <span aria-hidden="true">{expanded ? '▾' : '▸'} </span>
                {name}
              </a>
            ) : panel ? (
              <span className="wide-only">{name}</span>
            ) : (
              name
            )}
          </th>
          {cells.map(({ key, className, written }) => (
            <td key={key} className={className}>
              {written}
            </td>
          ))}
        </tr>
        {panel && (
          <tr id={panel} className="phone-only row-more">
            <td colSpan={phoneCount}>
              <dl>
                {more.map((cell) => (
                  <div key={cell.key}>
                    <dt>{sortLink(cell)}</dt>
                    <dd>{cell.written}</dd>
                  </div>
                ))}
              </dl>
              {fold && (
                <a href={fold} aria-expanded={expanded}>
                  {expanded ? 'Hide' : 'Show'} holdings in {name}
                </a>
              )}
            </td>
          </tr>
        )}
      </Fragment>
    );
  }

  return (
    <table className="metron-table">
      <thead>
        <tr>
          {[{ ...label, className: undefined }, ...fields].map((column) => (
            <th
              key={column.key}
              scope="col"
              className={column.className}
              aria-sort={
                sorted?.key === column.key ? (sort?.direction === 'asc' ? 'ascending' : 'descending') : undefined
              }
            >
              {sortLink(column)}
            </th>
          ))}
        </tr>
      </thead>
      {sections.length === 0 && (
        <tbody>
          <tr>
            <td className={columnCount > phoneCount ? 'wide-only' : undefined} colSpan={columnCount}>
              {empty}
            </td>
            {columnCount > phoneCount && (
              <td className="phone-only" colSpan={phoneCount}>
                {empty}
              </td>
            )}
          </tr>
        </tbody>
      )}
      {sections.map(({ heading, rows }) => {
        const key = sectionKey(heading);
        const expanded = !folded.has(key);
        return (
          <tbody key={key}>
            {line(heading, expanded)}
            {expanded && order(rows).map((row) => line(row))}
          </tbody>
        );
      })}
      {total !== null && <tfoot>{line(total)}</tfoot>}
    </table>
  );
}
