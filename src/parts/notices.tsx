import { old } from '../core/old.ts';
import { marketDate } from './positions.ts';

type Input = {
  now: string;
  freshness: { tradingDays: readonly string[]; sharesAsOf: Record<string, string> };
  accounts: Record<string, readonly { day: string }[]>;
};

/** What is old in the whole portfolio, on whichever page and for whichever accounts. */
export function Notices({ now, freshness, accounts }: Input) {
  const {
    prices,
    evening,
    accounts: behind,
  } = old({
    today: marketDate.format(new Date(now)),
    tradingDays: freshness.tradingDays,
    sharesAsOf: new Map(Object.entries(freshness.sharesAsOf)),
    evenings: new Map(Object.entries(accounts).map(([name, evenings]) => [name, evenings.map(({ day }) => day)])),
  });
  return (
    <div role="status">
      {prices &&
        (prices.day ? (
          <p>
            The newest closing prices are of <time>{prices.day}</time>. Without a newer quote, values and changes of the
            day are of that day.
          </p>
        ) : (
          <p>No prices of the market could be read.</p>
        ))}
      {evening && (
        <p>
          The last evening is of <time>{evening.last}</time>; the last closed day was <time>{evening.closed}</time>.
        </p>
      )}
      {behind.length > 0 && (
        <p>
          {behind.map(({ account, day }) => (
            <span key={account}>
              {account}: {day ? 'shares as of ' : 'no shares yet'}
              {day && <time>{day}</time>}.{' '}
            </span>
          ))}
        </p>
      )}
    </div>
  );
}
