import { close } from './account-return.ts';
import { cashMoves, movesShares, sharesAfter, type Transaction } from './transactions.ts';

type Evening = { day: string; cash: number | null; shares: Readonly<Record<string, number>> | null };

/** More that is due than this is no late report. Each one more doubles the work. */
const most = 12;

/** The most of these rows that explain the evening, rather without the newest. All of them if none do. */
function explaining<Row>(rows: Row[], explain: (some: Row[]) => boolean): Row[] {
  if (explain(rows) || rows.length > most) return rows;
  for (let left = 1; left < 2 ** rows.length; left++) {
    const some = rows.filter((_, i) => !(left & (1 << (rows.length - 1 - i))));
    if (explain(some)) return some;
  }
  return rows;
}

/**
 * The transactions dated to the day on which they count for returns. A broker can list one days after its date, and
 * holdings can be a day behind, so the shares and the cash of an evening say which transactions it has. One that an
 * evening lacks waits for the next. Before the first evening, each counts on its own day.
 */
export function counted<Row extends Transaction>(transactions: readonly Row[], evenings: readonly Evening[]): Row[] {
  let waiting = transactions.toSorted((a, b) => a.date.localeCompare(b.date));
  const result: Row[] = [];
  let before: Evening | undefined;
  for (const evening of evenings.toSorted((a, b) => a.day.localeCompare(b.day))) {
    const due = waiting.filter(({ date }) => date <= evening.day);
    const taken = new Set(before ? within(due, before, evening) : due);
    for (const one of due) {
      if (!taken.has(one)) continue;
      // What the evening before lacked can't count on that evening or sooner.
      result.push(before && one.date <= before.day ? { ...one, date: evening.day } : one);
    }
    waiting = waiting.filter((one) => !taken.has(one));
    before = evening;
  }
  return (before ? result : waiting).toSorted((a, b) => a.date.localeCompare(b.date));
}

function within<Row extends Transaction>(due: Row[], before: Evening, evening: Evening): Row[] {
  const [from, to] = [before.shares, evening.shares];
  const symbols = Map.groupBy(due.filter(movesShares), (one) => one.symbol);
  const taken = [...symbols].flatMap(([symbol, rows]) => {
    if (!from || !to) return rows;
    return explaining(rows, (some) =>
      close(
        to[symbol] ?? 0,
        some.reduce((shares, one) => sharesAfter(one, shares), from[symbol] ?? 0),
        1e-6,
      ),
    );
  });
  const others = due.filter((one) => !movesShares(one));
  const [start, end] = [before.cash, evening.cash];
  // The cash of an evening is one sum in dollars, so other currencies move it without a transaction.
  const foreign = due.flatMap(cashMoves).some(([currency]) => currency !== 'USD');
  if (start === null || end === null || foreign) return [...taken, ...others];
  const cash = (rows: Row[]) => rows.flatMap(cashMoves).reduce((sum, [, amount]) => sum + amount, 0);
  const rest = start + cash(taken);
  return [...taken, ...explaining(others, (some) => close(end, rest + cash(some), 0.01))];
}
