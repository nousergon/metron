import { figure } from '../../parts/figures.ts';
import { writeFigure } from '../../parts/table.tsx';
import type { calculate, rivals } from './calculate.ts';

type Span = ReturnType<typeof calculate>['returns'][number];

/** The numbers behind the return of a span, so that they can be checked by hand. Each has its own reason if unknown. */
export function Worked({ span, compared }: { span: Span; compared: typeof rivals }) {
  const { title, period, funds, alone, gain } = span;
  const value = (day: string, worth: number | null) =>
    [`Value on ${day}`, figure(worth, `${day} cash unknown`), 'dollars'] as const;
  const outside =
    period && figure(period.outsideReason === null ? period.outsideMoney : null, period.outsideReason ?? '');
  return (
    <details className="metron-table">
      <summary>How is “{title}” worked out?</summary>
      {alone !== null && <p>The return is that of the holdings alone. These sums are of the whole account.</p>}
      <dl className="metron-table">
        {[
          ...(period ? [value(period.from, period.start), value(period.to, period.end)] : []),
          ...(outside === null ? [] : [['Money from outside', outside, 'signed dollars'] as const]),
          ['Gain: end less start less money from outside', gain, 'signed dollars'] as const,
        ].map(([label, one, format]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{writeFigure(one, format)}</dd>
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
                {fund && (
                  <>
                    {fund.opening.close.toFixed(2)} on <time>{fund.opening.day}</time>, {fund.closing.close.toFixed(2)}{' '}
                    on <time>{fund.closing.day}</time>, with dividends and splits{' '}
                  </>
                )}
                {writeFigure(figure(fund?.change, 'No price for a day of this span.'), 'percent')}
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}
