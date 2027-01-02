import { backwards, returned } from '../core/second-way.ts';
import { spans } from '../parts/returns.ts';
import type { StoredAccount } from '../store/portfolio.ts';
import { type Choosable, perChoice } from './figures.ts';

type Result = 'same' | 'different' | 'unknown';

/** What two ways may differ by: a tenth of a percent, and a twentieth of what has no close of its day. */
const LIMIT = 0.001;
const LOOSE = 0.05;

function compared(ours: number | null, theirs: number | null, limit: number): Result {
  if (ours === null || theirs === null) return 'unknown';
  return Math.abs(ours - theirs) <= limit ? 'same' : 'different';
}

/** The recorded evenings, and the returns that the pages make of them, against the transactions alone. Only counts leave. */
export function secondWay(stored: readonly StoredAccount[], data: Choosable) {
  const accounts = stored.map(({ statement, evenings }) => {
    // Shares that are older than the cash, as after an incomplete list, don't belong to it.
    const { day, cash, transactions, holdings } = statement?.holdings.complete
      ? statement
      : { day: '', cash: null, transactions: [], holdings: { rows: [] } };
    return {
      day,
      cash,
      transactions,
      holdings: holdings.rows,
      evenings: new Map(evenings.map((one) => [one.day, one])),
    };
  });
  const days = [...new Set(accounts.flatMap(({ evenings }) => [...evenings.keys()]))].sort();
  const input = {
    accounts,
    closes: new Map(
      Object.entries(data.market.histories ?? {}).map(([symbol, rows]) => [
        symbol,
        new Map((rows ?? []).map(({ day, close }) => [day, close])),
      ]),
    ),
    rates: data.portfolio.ratesByDay,
  };

  const evenings = { same: 0, different: 0, unknown: 0 };
  for (const { day, value, loose } of backwards({ ...input, days })) {
    const recorded = accounts.reduce<number | null>((sum, account) => {
      const one = account.evenings.get(day);
      return sum === null || one?.holdings == null || one.cash === null ? null : sum + one.holdings + one.cash;
    }, 0);
    evenings[compared(value, recorded, LIMIT * Math.abs(recorded ?? 0) + LOOSE * loose)]++;
  }

  // The pages add up only what every account has an evening for. Across a gap, money from outside counts from its start,
  // so the same days have to be left out here.
  const shared = days.filter((day) =>
    accounts.every(({ evenings: own }) => own.get(day)?.holdings != null && own.get(day)?.shares != null),
  );
  const points = backwards({ ...input, days: shared });
  const [all] = perChoice(data);
  if (!all) throw new Error('No accounts');
  const { history } = all.chosen;
  const today = data.freshness.tradingDays.at(-1) ?? '';
  const { month, year, twelveMonths } = spans(history, new Set(Object.keys(history.accounts)), today);
  const against = (shown: typeof month): Result => {
    const own = shown && returned(points, shown.from, shown.to);
    return compared(own?.change ?? null, shown?.afterCosts ?? null, LIMIT + LOOSE * (own?.loose ?? 0));
  };
  return { evenings, month: against(month), year: against(year), twelveMonths: against(twelveMonths) };
}
