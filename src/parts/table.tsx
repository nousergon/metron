import { Fragment, type ReactNode, useId } from 'react';
import { type Query, readTableAddress, writeTableAddress } from './table-address.ts';
import './table.css';

export type Figure = number | { value: number | null; reason: string; reported?: boolean };

type Format = keyof typeof formats;
/** With `phone`, a narrow screen prefers it. One of `details` is only in the row's details there. */
type Column = { key: string; title: string; phone?: boolean | 'details' };
type TextColumn<Row> = Column & { get: (row: Row) => string };
type LabelColumn<Row> = TextColumn<Row> & {
  detail?: (row: Row) => ReactNode;
  sectionKey?: (row: Row) => string;
};
export type FigureColumn<Row> = Column & { format: Format; get: (row: Row) => Figure | undefined };

type Props<Row> = {
  query: Query;
  fixed?: boolean; // Keep the given order, without links to sort: for a page with several tables.
  pinLast?: boolean; // Keep the last row of each section out of the sort.
  columns: readonly [LabelColumn<Row>, ...(FigureColumn<Row> | TextColumn<Row>)[]];
  groups?: readonly { name: string; columns: readonly FigureColumn<Row>[] }[] | undefined;
  sections: readonly { heading?: Row; rows: readonly Row[] }[];
  total: Row | null;
  empty: string;
};

function writeAge(days: number) {
  if (days < 60) return `${Math.floor(days)}d`;
  if (days < 730) return `${Math.floor((days * 12) / 365.25)}mo`;
  return `${(days / 365.25).toFixed(1)}y`;
}

const dollars = { style: 'currency', currency: 'USD' } as const;
const formats = {
  compact: new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }),
  ratio: new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
  number: new Intl.NumberFormat('en-US', { maximumFractionDigits: 20 }),
  'two digits': new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }),
  dollars: new Intl.NumberFormat('en-US', { ...dollars, signDisplay: 'negative' }),
  'signed dollars': new Intl.NumberFormat('en-US', { ...dollars, signDisplay: 'exceptZero' }),
  percent: new Intl.NumberFormat('en-US', {
    style: 'percent',
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
    signDisplay: 'exceptZero',
  }),
  share: new Intl.NumberFormat('en-US', { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 }),
  month: new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', year: 'numeric' }),
  age: { formatToParts: (days: number) => [{ type: 'literal', value: writeAge(days) }] },
  // Two digits, so that a column of small parts adds up as shown.
  points: new Intl.NumberFormat('en-US', {
    style: 'percent',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    signDisplay: 'exceptZero',
  }),
};

function figureValue(figure: Figure | undefined) {
  const value = typeof figure === 'number' ? figure : (figure?.value ?? null);
  return Number.isFinite(value) ? value : null;
}

function writeDates(text: string) {
  const parts = text.split(/\b(\d{4}-\d{2}-\d{2})\b/);
  return parts.length === 1 ? text : parts.map((part, index) => (index % 2 ? <time key={index}>{part}</time> : part));
}

export function writeFigure(figure: Figure | undefined, format: Format) {
  if (figure === undefined) return null;
  const value = figureValue(figure);
  const parts = value === null ? [] : formats[format].formatToParts(value);
  const sign = parts.find((part) => part.type === 'minusSign' || part.type === 'plusSign')?.type;
  const signed = format === 'signed dollars' || format === 'percent' || format === 'points';
  const colour = !signed ? undefined : sign === 'minusSign' ? 'loss' : sign === 'plusSign' ? 'gain' : undefined;
  const text =
    value === null ? '—' : parts.map((part) => (part.type === 'compact' ? ` ${part.value}` : part.value)).join('');
  const written = <span className={colour}>{text}</span>;
  if (typeof figure === 'number') return written;
  const partial = value !== null && !figure.reported;
  return (
    <details>
      <summary
        title={figure.reported ? figure.reason : undefined}
        aria-label={`${text}: ${partial ? 'partial sum' : value === null ? 'unavailable' : figure.reason}`}
      >
        {written}
        {partial && '*'}
      </summary>
      {writeDates(figure.reason)}
    </details>
  );
}

function writeText(text: string) {
  return text ? <span>{text}</span> : null;
}

const phoneLimit = 4;

export function Table<Row>({ columns: base, groups, sections, total, empty, query, pinLast, fixed }: Props<Row>) {
  const id = useId();
  const [label, ...common] = base;
  const figures: ((FigureColumn<Row> | TextColumn<Row>) & { group?: string })[] = groups
    ? common.concat(
        groups.flatMap(({ name, columns }) =>
          columns.map((column) => ({ ...column, group: name, key: `${name}-${column.key}` })),
        ),
      )
    : common;
  const columns = [label, ...figures];
  const { sort: chosen, folded } = readTableAddress(query);
  const sort = fixed ? undefined : chosen;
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

  function sortLink({ key, title: text }: Column) {
    const title = text.replaceAll('-', '\u2011');
    if (fixed) return title;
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
    const shown = groups
      ? index < common.length
      : column.phone === 'details'
        ? false
        : columnCount <= phoneLimit || index === 0 || (column.phone && phoneCount < phoneLimit);
    if (shown) phoneCount++;
    return { ...column, className: shown ? undefined : 'wide-only' };
  });

  const sectionKey = label.sectionKey ?? label.get;
  let disclosures = 0;
  const named = new Map<string, number>();
  function line(row: Row, expanded?: boolean) {
    const name = label.get(row);
    const writtenName = writeDates(name);
    // Two transactions of one day have the same name.
    const same = named.get(name) ?? 0;
    named.set(name, same + 1);
    const cells = fields.map((column) => ({
      ...column,
      written: 'format' in column ? writeFigure(column.get(row), column.format) : writeText(column.get(row)),
    }));
    const more = cells.filter(({ className, written }) => className && written !== null);
    const panel = more.length ? `${id}-${++disclosures}` : undefined;
    const fold = expanded === undefined ? undefined : writeTableAddress(query, { section: sectionKey(row) });
    const detail = !fold && label.detail?.(row);
    const inPanel = panel && label.phone === 'details' && detail;
    return (
      <Fragment key={same ? `${name} ${same}` : name}>
        <tr>
          <th scope={fold ? 'rowgroup' : 'row'}>
            {panel && (
              <details className="phone-only row-toggle">
                <summary aria-controls={panel}>{writtenName}</summary>
              </details>
            )}
            {inPanel ? <span className="wide-only">{detail}</span> : detail}
            {fold ? (
              <a href={fold} aria-expanded={expanded} className={panel ? 'wide-only' : undefined}>
                <span aria-hidden="true">{expanded ? '▾' : '▸'} </span>
                {writtenName}
              </a>
            ) : panel ? (
              <span className="wide-only">{writtenName}</span>
            ) : (
              writtenName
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
                    <dt>
                      {cell.group}
                      {sortLink(cell)}
                    </dt>
                    <dd>{cell.written}</dd>
                  </div>
                ))}
              </dl>
              {inPanel}
              {fold && (
                <a href={fold} aria-expanded={expanded}>
                  {expanded ? 'Hide' : 'Show'} holdings in {writtenName}
                </a>
              )}
            </td>
          </tr>
        )}
      </Fragment>
    );
  }

  const table = (
    <table className="metron-table">
      <thead>
        {groups && (
          <tr className="wide-only">
            <th colSpan={base.length} />
            {groups.map(({ name, columns }) => (
              <th key={name} scope="colgroup" colSpan={columns.length}>
                {name}
              </th>
            ))}
          </tr>
        )}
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
        const key = heading && sectionKey(heading);
        const expanded = key === undefined || !folded.has(key);
        return (
          <tbody key={key ?? ''} className={heading ? undefined : 'plain'}>
            {heading && line(heading, expanded)}
            {expanded && order(rows).map((row) => line(row))}
          </tbody>
        );
      })}
      {total !== null && <tfoot>{line(total)}</tfoot>}
    </table>
  );
  return groups ? <div className="table-scroll">{table}</div> : table;
}
