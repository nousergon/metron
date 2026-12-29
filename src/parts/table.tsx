import { Fragment } from 'react';
import './table.css';

export type Figure = number | { value: number | null; reason: string };

type Format = keyof typeof formats;
type LabelColumn<Row> = { title: string; get: (row: Row) => string };
type FigureColumn<Row> = { title: string; format: Format; phone?: boolean; get: (row: Row) => Figure | undefined };

type Props<Row> = {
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

function writeFigure(figure: Figure | undefined, format: Format) {
  if (figure === undefined) return null;
  const value = typeof figure === 'number' ? figure : figure.value;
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

export function Table<Row>({ columns: [label, ...figures], sections, total, empty }: Props<Row>) {
  const columnCount = figures.length + 1;
  let phoneCount = 1;
  const fields = figures.map((column, index) => {
    const shown = columnCount <= phoneLimit || index === 0 || (column.phone && phoneCount < phoneLimit);
    if (shown) phoneCount++;
    return { ...column, className: shown ? undefined : 'wide-only' };
  });

  function line(row: Row, scope: 'row' | 'rowgroup' = 'row') {
    const name = label.get(row);
    const cells = fields.map(({ title, format, get, className }) => ({
      title,
      className,
      written: writeFigure(get(row), format),
    }));
    const more = cells.filter(({ className, written }) => className && written !== null);
    return (
      <Fragment key={name}>
        <tr>
          <th scope={scope}>{name}</th>
          {cells.map(({ title, className, written }) => (
            <td key={title} className={className}>
              {written}
            </td>
          ))}
        </tr>
        {more.length > 0 && (
          <tr className="phone-only row-more">
            <td colSpan={phoneCount}>
              <details>
                <summary className="row-toggle" aria-label={`More for ${name}`}>
                  More
                </summary>
                <dl>
                  {more.map(({ title, written }) => (
                    <div key={title}>
                      <dt>{title}</dt>
                      <dd>{written}</dd>
                    </div>
                  ))}
                </dl>
              </details>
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
          <th scope="col">{label.title}</th>
          {fields.map(({ title, className }) => (
            <th key={title} scope="col" className={className}>
              {title}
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
      {sections.map(({ heading, rows }) => (
        <tbody key={label.get(heading)}>
          {line(heading, 'rowgroup')}
          {rows.map((row) => line(row))}
        </tbody>
      ))}
      {total !== null && <tfoot>{line(total)}</tfoot>}
    </table>
  );
}
