import styles from './chart.module.css';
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
  format?: Format | ((value: number) => string);
};

const COLOURS = ['#1f77b4', '#d62728', '#2e7d32', '#9467bd', '#b35900', '#006d77'];
const DASHES = ['', '7 4', '2 4', '9 3 2 3', '1 5', '11 4 2 4'];
const DRAWING_WIDTH = 420;
const END_WIDTH = 220;
const HEIGHT = 260;
const TOP = 16;
const BOTTOM = 32;
const PLOT_RIGHT_PAD = 8;
const PLOT_HEIGHT = HEIGHT - TOP - BOTTOM;
const AXIS_SIZE = 13;
const END_SIZE = 13;
const END_GAP = 18;

function write(value: number, format: Format | ((value: number) => string)): string {
  return typeof format === 'function' ? format(value) : formatValue(value, format);
}

function labelWidth(text: string, fontSize: number): number {
  return text.length * fontSize * 0.62;
}

function onePointPerDay(points: readonly Point[]): Point[] {
  const byDay = new Map<string, number | null>();
  for (const point of points) byDay.set(point.day, point.value);
  return [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([day, value]) => ({ day, value }));
}

export function Chart(props: ChartProps) {
  const lines = (props.lines ?? []).slice(0, 6).map((line) => ({
    name: line.name,
    points: onePointPerDay(line.points),
  }));
  const format = props.format ?? 'plain';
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
  const tickLabels = ticks.map((tick) => write(tick, format));
  const left = Math.max(36, ...tickLabels.map((label) => Math.ceil(labelWidth(label, AXIS_SIZE) + 10)));
  const plotWidth = DRAWING_WIDTH - left - PLOT_RIGHT_PAD;
  const lowest = ticks[0] ?? low;
  const highest = ticks.at(-1) ?? high;
  const domain = highest === lowest ? 1 : highest - lowest;
  const x = (day: string) =>
    left + (first === undefined || last === undefined ? 0 : dayPosition(day, first, last)) * plotWidth;
  const y = (value: number) => TOP + ((highest - value) / domain) * PLOT_HEIGHT;
  const marksAtBottom: DayMark[] =
    days.length === 0 ? [] : dayMarks(days, plotWidth).map((mark) => ({ ...mark, x: mark.x + left }));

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
  const endY = labelPositions(ends, END_GAP, TOP, TOP + PLOT_HEIGHT);
  const description =
    props.description ??
    `Line chart of ${lines.map((line) => line.name).join(', ') || 'no lines'}${first && last ? ` from ${first} to ${last}` : ''}.`;

  return (
    <figure className={styles.chart}>
      <figcaption className={styles.caption}>{props.title}</figcaption>
      <ul className={styles.legend} aria-hidden="true">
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
      <div className={styles.plot}>
        <div className={styles.drawing}>
          <svg
            className={styles.drawingSvg}
            viewBox={`0 0 ${DRAWING_WIDTH} ${HEIGHT}`}
            role="img"
            aria-label={props.title}
          >
            <title>{props.title}</title>
            <desc>{description}</desc>
            {ticks.map((tick, index) => (
              <g key={tick}>
                <line
                  x1={left}
                  y1={y(tick)}
                  x2={left + plotWidth}
                  y2={y(tick)}
                  stroke="currentColor"
                  strokeOpacity="0.15"
                />
                <text
                  x={left - 8}
                  y={y(tick)}
                  dominantBaseline="middle"
                  textAnchor="end"
                  fontSize={AXIS_SIZE}
                  fill="currentColor"
                >
                  {tickLabels[index]}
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
                textAnchor={mark.x < left + 16 ? 'start' : mark.x > left + plotWidth - 16 ? 'end' : 'middle'}
                fontSize={AXIS_SIZE}
                fill="currentColor"
              >
                {mark.label}
              </text>
            ))}
          </svg>
        </div>
        <div className={styles.ends}>
          <svg className={styles.endsSvg} viewBox={`0 0 ${END_WIDTH} ${HEIGHT}`} aria-hidden="true">
            {lines.map((line, index) => (
              <text
                key={line.name}
                x={4}
                y={endY[index] ?? TOP}
                dominantBaseline="middle"
                fontSize={END_SIZE}
                fill={COLOURS[index]}
              >
                {line.name}
              </text>
            ))}
          </svg>
        </div>
      </div>
      <details className={styles.table}>
        <summary>Show data table</summary>
        <div className={styles.tableScroll}>
          <table className={styles.dataTable}>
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
                    return (
                      <td key={line.name}>
                        {value === null || value === undefined || !Number.isFinite(value) ? '' : write(value, format)}
                      </td>
                    );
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

export default Chart;
