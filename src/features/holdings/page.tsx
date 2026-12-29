import { newYorkZone, type PricesNowResult } from '../../core/prices-now.ts';
import { Table } from '../../parts/table.tsx';
import { calculate, type Row } from './calculate.ts';
import type { HoldingsProps } from './feature.ts';

const clock = new Intl.DateTimeFormat('en-US', {
  timeZone: newYorkZone,
  hour: 'numeric',
  minute: '2-digit',
  hourCycle: 'h23',
});
const calendar = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });

function priceLine({ state, at, day }: PricesNowResult) {
  if (state === 'closed' && day) {
    const date = new Date(day);
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day) {
      return `Closing prices of ${calendar.format(date)}`;
    }
  } else if (state !== 'closed' && at) {
    const time = Date.parse(at);
    if (Number.isFinite(time)) {
      const when = clock.format(time);
      return state === 'open' ? `Live prices, ${when} in New York` : `Prices of ${when}, the newest we have`;
    }
  }
  return 'Price timing unavailable';
}

export default function Holdings(props: HoldingsProps) {
  return (
    <>
      <h1>Holdings</h1>
      <p>{priceLine(props.pricing)}</p>
      <Table<Row>
        {...calculate(props)}
        columns={[
          { title: 'Symbol', get: (row) => row.name },
          { title: 'Value', format: 'dollars', get: (row) => row.value },
          { title: 'Day ($)', format: 'signed dollars', get: (row) => row.dayChange },
          { title: 'Day (%)', format: 'percent', phone: true, get: (row) => row.dayShare },
          { title: 'Before open (%)', format: 'percent', get: (row) => row.overnight },
          { title: 'Since open (%)', format: 'percent', get: (row) => row.sinceOpen },
          { title: 'Gain ($)', format: 'signed dollars', get: (row) => row.gain },
          { title: 'Gain (%)', format: 'percent', phone: true, get: (row) => row.share },
          { title: 'Shares', format: 'number', get: (row) => row.shares },
          { title: 'Cost', format: 'dollars', get: (row) => row.cost },
        ]}
        empty="No holdings."
      />
    </>
  );
}
