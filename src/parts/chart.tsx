import {
  type DayMark,
  dayMarks,
  dayPosition,
  type Format,
  formatValue,
  labelPositions,
  linePath,
  marks,
  type Point,
} from './scale.ts';

export type ChartLine = {
  name: string;
  points: readonly Point[];
};

export type ChartProps = {
  title: string;
  description?: string;
  lines?: readonly ChartLine[];
  series?: readonly ChartLine[];
  format?: Format | ((value: number) => string);
  valueFormat?: Format;
};

const COLOURS = ['#1f77b4', '#d62728', '#2e7d32', '#9467bd', '#b35900', '#006d77'];
const DASHES = ['', '7 4', '2 4', '9 3 2 3', '1 5', '11 4 2 4'];
const WIDTH = 640;
const HEIGHT = 240;
const LEFT = 58;
const RIGHT = 14;
const TOP = 14;
const BOTTOM = 30;
const PLOT_WIDTH = WIDTH - LEFT - RIGHT;
const PLOT_HEIGHT = HEIGHT - TOP - BOTTOM;

const STYLE = `
.metron-chart { max-width: 100%; margin: 0 0 2rem; font: 13px/1.4 system-ui, sans-serif; }
.metron-chart figcaption { font-weight: 600; margin-bottom: 6px; }
.metron-chart-plot { display: flex; align-items: stretch; min-width: 0; }
.metron-chart-drawing { flex: 1 1 auto; min-width: 0; }
.metron-chart-drawing svg { display: block; width: 100%; height: auto; }
.metron-chart-ends { position: relative; flex: 0 0 132px; font-size: 12px; }
.metron-chart-ends span { position: absolute; left: 0; white-space: nowrap; transform: translateY(-50%); }
.metron-chart-legend { display: none; list-style: none; margin: 0 0 8px; padding: 0; flex-wrap: wrap; gap: 4px 12px; }
.metron-chart-legend li { display: flex; align-items: center; gap: 4px; white-space: nowrap; }
.metron-chart-table { margin-top: 8px; max-width: 100%; }
.metron-chart-table summary { cursor: pointer; }
.metron-chart-table-scroll { overflow-x: auto; max-width: 100%; }
.metron-chart-table table { border-collapse: collapse; font-size: 12px; }
.metron-chart-table th, .metron-chart-table td { padding: 2px 6px; text-align: right; white-space: nowrap; }
.metron-chart-table th:first-child { text-align: left; }
@media (max-width: 480px) {
  .metron-chart-ends { display: none; }
  .metron-chart-legend { display: flex; }
}
`;

function write(value: number, format: Format | ((value: number) => string)): string {
  return typeof format === 'function' ? format(value) : formatValue(value, format);
}

export function Chart(props: ChartProps) {
  const lines = (props.lines ?? props.series ?? []).slice(0, 6);
  const format = props.format ?? props.valueFormat ?? 'plain';
  const days = [...new Set(lines.flatMap((line) => line.points.map((point) => point.day)))].sort();
  const byDay = lines.map((line) => new Map(line.points.map((point) => [point.day, point.value])));
  const first = days[0];
  const last = days.at(-1);
  const values = lines.flatMap((line) =>
    line.points.flatMap((point) => (point.value === null || !Number.isFinite(point.value) ? [] : [point.value])),
  );
  const low = values.length > 0 ? Math.min(...values) : 0;
  const high = values.length > 0 ? Math.max(...values) : 1;
  const ticks = marks(low, high);
  const lowest = ticks[0] ?? low;
  const highest = ticks.at(-1) ?? high;
  const domain = highest === lowest ? highest - lowest + 1 : highest - lowest;
  const x = (day: string) =>
    LEFT + (first === undefined || last === undefined ? 0 : dayPosition(day, first, last)) * PLOT_WIDTH;
  const y = (value: number) => TOP + ((highest - value) / domain) * PLOT_HEIGHT;
  const marksAtBottom: DayMark[] =
    days.length === 0 ? [] : dayMarks(days, PLOT_WIDTH).map((mark) => ({ ...mark, x: mark.x + LEFT }));

  const ends = lines.map((line) => {
    const points = line.points;
    let at = TOP + PLOT_HEIGHT / 2;
    for (let i = points.length - 1; i >= 0; i--) {
      const point = points[i];
      if (point && point.value !== null && Number.isFinite(point.value)) {
        at = y(point.value);
        break;
      }
    }
    return at;
  });
  const endY = labelPositions(ends, 18, TOP, TOP + PLOT_HEIGHT);
  const description =
    props.description ??
    `Line chart of ${lines.map((line) => line.name).join(', ') || 'no lines'}${first && last ? ` from ${first} to ${last}` : ''}.`;

  return (
    <figure className="metron-chart">
      <style>{STYLE}</style>
      <figcaption>{props.title}</figcaption>
      <ul className="metron-chart-legend" aria-hidden="true">
        {lines.map((line, index) => (
          <li key={line.name}>
            <svg width="24" height="8" aria-hidden="true">
              <line
                x1="0"
                y1="4"
                x2="24"
                y2="4"
                stroke={COLOURS[index]}
                strokeWidth="2"
                strokeDasharray={DASHES[index] || undefined}
              />
            </svg>
            {line.name}
          </li>
        ))}
      </ul>
      <div className="metron-chart-plot">
        <div className="metron-chart-drawing">
          <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img" aria-label={props.title}>
            <title>{props.title}</title>
            <desc>{description}</desc>
            {ticks.map((tick) => (
              <g key={tick}>
                <line
                  x1={LEFT}
                  y1={y(tick)}
                  x2={LEFT + PLOT_WIDTH}
                  y2={y(tick)}
                  stroke="currentColor"
                  strokeOpacity="0.15"
                />
                <text x={LEFT - 8} y={y(tick) + 4} textAnchor="end" fontSize="11" fill="currentColor">
                  {write(tick, format)}
                </text>
              </g>
            ))}
            {lines.map((line, index) => (
              <path
                key={line.name}
                d={linePath(line.points, x, y)}
                fill="none"
                stroke={COLOURS[index]}
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray={DASHES[index] || undefined}
              />
            ))}
            {marksAtBottom.map((mark) => (
              <text
                key={mark.day}
                x={mark.x}
                y={HEIGHT - 8}
                textAnchor={mark.x < LEFT + 16 ? 'start' : mark.x > LEFT + PLOT_WIDTH - 16 ? 'end' : 'middle'}
                fontSize="11"
                fill="currentColor"
              >
                {mark.label}
              </text>
            ))}
          </svg>
        </div>
        <div className="metron-chart-ends" aria-hidden="true">
          {lines.map((line, index) => (
            <span key={line.name} style={{ top: `${((endY[index] ?? TOP) / HEIGHT) * 100}%`, color: COLOURS[index] }}>
              {line.name}
            </span>
          ))}
        </div>
      </div>
      <details className="metron-chart-table">
        <summary>Show data table</summary>
        <div className="metron-chart-table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Day</th>
                {lines.map((line) => (
                  <th key={line.name} scope="col">
                    {line.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {days.map((day) => (
                <tr key={day}>
                  <th scope="row">{day}</th>
                  {lines.map((line, index) => {
                    const value = byDay[index]?.get(day);
                    return <td key={line.name}>{value === null || value === undefined ? '' : write(value, format)}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

export const LineChart = Chart;
export default Chart;
