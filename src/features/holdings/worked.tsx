import { Fragment } from 'react';
import { amount, figure } from '../../parts/figures.ts';
import { writeFigure } from '../../parts/table.tsx';
import type { calculate, rivals } from './calculate.ts';

/** From here on, a day is more often a deposit or a transfer that was reported wrongly than the market. */
const unusual = 0.08;

type Span = ReturnType<typeof calculate>['returns'][number];

/** The numbers behind the return of a span, so that they can be checked by hand. */
export function Worked({ span, compared }: { span: Span; compared: typeof rivals }) {
  const { title, period, largest, funds, alone, gain } = span;
  const parts = period
    ? ([
        [`Value on ${period.from}`, figure(period.start, 'Cash unknown.'), 'dollars'],
        [`Value on ${period.to}`, figure(period.end, 'Cash unknown.'), 'dollars'],
        [
          'Money from outside',
          figure(period.outsideKnown ? period.outsideMoney : null, period.reason ?? ''),
          'signed dollars',
        ],
        ['Gain: end less start less money from outside', gain, 'signed dollars'],
      ] as const)
    : [];
  return (
    <details className="metron-table">
      <summary>How is “{title}” worked out?</summary>
      {alone !== null && <p>The return is that of the holdings alone. These sums are of the whole account.</p>}
      {!period && <p>{amount(gain) === null && typeof gain === 'object' && gain.reason}</p>}
      <dl className="metron-table">
        {parts.map(([label, value, format]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{writeFigure(value, format)}</dd>
          </div>
        ))}
      </dl>
      {period && compared.length > 0 && (
        <ul>
          {compared.map(({ symbol, name }) => {
            const fund = funds[symbol];
            return (
              <li key={symbol}>
                {name} ({symbol}):{' '}
                {fund?.closes.map(({ day, close }, i) => (
                  // Both evenings can have the same close.
                  <Fragment key={String(i)}>
                    {close.toFixed(2)} on <time>{day}</time>,{' '}
                  </Fragment>
                ))}
                with dividends {writeFigure(figure(fund?.change, 'No price for a day of this span.'), 'percent')}
              </li>
            );
          })}
        </ul>
      )}
      {largest.length > 0 && (
        <>
          <p>The days with the largest returns:</p>
          <ul>
            {largest.map((day) => (
              <li key={day.to}>
                <time>{day.to}</time> {writeFigure(day.return, 'percent')} {writeFigure(day.gain, 'signed dollars')}
                {Math.abs(day.return) > unusual &&
                  ' Look at this day first: so large a change is more often a deposit or a transfer that was reported wrongly than the market.'}
              </li>
            ))}
          </ul>
        </>
      )}
    </details>
  );
}
