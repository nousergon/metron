import { useId } from 'react';
import { datedPoints, dayMarks, dayPosition, linePath, marks, type Point, valueRow } from './scale.ts';
import './chart.css';

const dashes = [undefined, '8 4', '2 4', '12 4 2 4', '5 3 2 3', '12 5'] as const;
const formats = { plain: 'decimal', dollars: 'currency', percent: 'percent' } as const;
type Format = keyof typeof formats;

type Props = {
  title: string;
  lines: readonly { name: string; points: readonly Point[] }[];
  events?: readonly { day: string; label: string; above: boolean }[];
  format: Format;
};

const WIDTH = 1000;
const HEIGHT = 240;

export function Chart({ title, lines, format, events = [] }: Props) {
  const id = useId();
  if (lines.length > dashes.length) throw new RangeError('Too many chart lines');
  const series = lines.map(({ name, points }, index) => ({ name, points: datedPoints(points), index }));
  let low = Infinity;
  let high = -Infinity;
  let first = Infinity;
  let last = -Infinity;
  for (const { points } of series) {
    for (const { time, value } of points) {
      first = Math.min(first, time);
      last = Math.max(last, time);
      if (value === null) continue;
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
  }
  const ticks = low === Infinity ? [] : marks(low, high).reverse();
  const options = { style: formats[format], currency: 'USD', maximumSignificantDigits: 21 } as const;
  const plain = new Intl.NumberFormat('en-US', options);
  const scientific = new Intl.NumberFormat('en-US', { ...options, notation: 'scientific' });
  const display = (value: number) =>
    Math.abs(value) >= 1e15 || (value !== 0 && Math.abs(value) < 1e-6) ? scientific.format(value) : plain.format(value);
  const x = (time: number) => Math.round(WIDTH * dayPosition(first, last, time));
  const rowY = (row: number, count: number) => (HEIGHT * (row + 0.5)) / count;
  const y = (value: number) => Math.round(rowY(valueRow(ticks, value), ticks.length));
  const paths = series.map((line) => ({ ...line, ...linePath(line.points, x, y) }));
  const drawn = paths.flatMap(({ end, ...line }) => (end ? [{ ...line, end }] : []));
  const ends = drawn.toSorted((a, b) => a.end.y - b.end.y);
  const unavailable = paths.filter(({ end }) => !end);
  const dates = drawn.length ? dayMarks(first, last) : [];

  function names(ordered: typeof drawn) {
    return ordered.map(({ index, name }) => (
      <li key={index}>
        <svg aria-hidden="true" width="28" height="12">
          <path d="M0 6H28" strokeDasharray={dashes[index]} />
        </svg>
        {name}
      </li>
    ));
  }

  return (
    <figure className="metron-chart">
      <figcaption>{title}</figcaption>
      {!drawn.length ? (
        <p>Data unavailable.</p>
      ) : (
        <>
          {unavailable.length > 0 && <p>Data unavailable: {unavailable.map(({ name }) => name).join(', ')}.</p>}
          <ul className="chart-key" aria-label="Chart lines">
            {names(drawn)}
          </ul>
          <div className="chart-grid">
            <div className="chart-ticks" aria-hidden="true">
              {ticks.map((value) => (
                <span key={value}>{display(value)}</span>
              ))}
            </div>
            <div className="chart-plot">
              <svg
                viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
                preserveAspectRatio="none"
                role="img"
                aria-labelledby={`${id}-title`}
                aria-describedby={`${id}-description`}
              >
                <title id={`${id}-title`}>{title}</title>
                <desc id={`${id}-description`}>
                  Daily values in {format === 'plain' ? 'plain numbers' : format}. Gaps indicate unavailable values.
                  Exact values are in the table below.
                </desc>
                <g className="chart-guides">
                  {ticks.map((value, index) => (
                    <path key={value} d={`M0 ${rowY(index, ticks.length)}H${WIDTH}`} />
                  ))}
                </g>
                <g className="chart-connectors">
                  {ends.map(({ end, index }, rank) => (
                    <path
                      key={index}
                      d={`M${end.x} ${end.y}L${WIDTH} ${rowY(rank, ends.length)}`}
                      strokeDasharray={dashes[index]}
                    />
                  ))}
                </g>
                {drawn.map(({ index, stroke, dots }) => (
                  <g key={index}>
                    {stroke && <path d={stroke} strokeDasharray={dashes[index]} />}
                    {dots && <path d={dots} strokeLinecap="round" />}
                  </g>
                ))}
                {events.map(({ day, label, above }) => (
                  <polygon
                    key={day + label}
                    fill="currentColor"
                    transform={`translate(${x(Date.parse(day))} ${above ? 0 : HEIGHT})`}
                    points={above ? '-10,0 10,0 0,10' : '-10,0 10,0 0,-10'}
                  >
                    <title>{`${label} ${day}`}</title>
                  </polygon>
                ))}
              </svg>
            </div>
            <ul className="chart-ends" aria-label="Chart lines">
              {names(ends)}
            </ul>
            <svg className="chart-dates" aria-hidden="true" width="100%" height="20">
              {dates.map(({ at, label }) => (
                <text key={at} x={`${at * 100}%`} y="15" textAnchor="middle">
                  {label}
                </text>
              ))}
            </svg>
          </div>
        </>
      )}
      {series.length > 0 && (
        <details>
          <summary>Data table</summary>
          {events.length > 0 && (
            <ul>
              {events.map(({ day, label }) => (
                <li key={day + label}>
                  {label} {day}
                </li>
              ))}
            </ul>
          )}
          <table>
            <caption>{title}</caption>
            <thead>
              <tr>
                <th scope="col">Day</th>
                <th scope="col">Value</th>
              </tr>
            </thead>
            {series.map(({ index, name, points }) => (
              <tbody key={index}>
                <tr>
                  <th scope="rowgroup" colSpan={2}>
                    {name}
                  </th>
                </tr>
                {points.length ? (
                  points.map(({ day, value }) => (
                    <tr key={day}>
                      <td>{day}</td>
                      <td>{value === null ? 'Unavailable' : display(value)}</td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={2}>Unavailable</td>
                  </tr>
                )}
              </tbody>
            ))}
          </table>
        </details>
      )}
    </figure>
  );
}
