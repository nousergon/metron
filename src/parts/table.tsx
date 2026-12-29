import './table.css';

export type Figure = number | { value: number | null; reason: string };

type Format = 'dollars' | 'signed dollars' | 'percent';
type LabelColumn<Row> = { title: string; get: (row: Row) => string };
type FigureColumn<Row> = { title: string; format: Format; get: (row: Row) => Figure | undefined };

type Props<Row> = {
  columns: readonly [LabelColumn<Row>, ...FigureColumn<Row>[]];
  sections: readonly { heading: Row; rows: readonly Row[] }[];
  total: Row | null;
  empty: string;
};

const dollars = { style: 'currency', currency: 'USD' } as const;
const formats = {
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
  const colour =
    format === 'dollars' ? undefined : sign === 'minusSign' ? 'loss' : sign === 'plusSign' ? 'gain' : undefined;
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

export function Table<Row>({ columns: [label, ...figures], sections, total, empty }: Props<Row>) {
  function line(row: Row, scope: 'row' | 'rowgroup' = 'row') {
    return (
      <tr key={label.get(row)}>
        <th scope={scope}>{label.get(row)}</th>
        {figures.map(({ title, format, get }) => (
          <td key={title}>{writeFigure(get(row), format)}</td>
        ))}
      </tr>
    );
  }

  return (
    <table className="metron-table">
      <thead>
        <tr>
          <th scope="col">{label.title}</th>
          {figures.map(({ title }) => (
            <th key={title} scope="col">
              {title}
            </th>
          ))}
        </tr>
      </thead>
      {sections.length === 0 && (
        <tbody>
          <tr>
            <td colSpan={figures.length + 1}>{empty}</td>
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
