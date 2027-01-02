import { close } from './account-return.ts';
import { cashMoves, movesShares, sharesAfter, type Transaction } from './transactions.ts';

type Evening = {
  day: string;
  cash: number | null;
  shares: Readonly<Record<string, number>> | null;
  /** Whether all of the cash was in dollars. */
  onlyDollars: boolean | null;
};
type Known = { cash: number; shares: Readonly<Record<string, number>> };
/** Some of the transactions are in an evening, the others are left. `cost` is how many, and a little more if old. */
type Way<Row> = { shares: number; cash: number; cost: number; left: { one: Row; more: Way<Row>['left'] } | null };

/** With more ways than this to explain an evening, only the newest transactions can be left. */
const most = 1024;

const sharesMatch = (actual: number, expected: number) => close(actual, expected, 1e-6);
const cashMatches = (actual: number, expected: number) => close(actual, expected, 0.01);
const cashOf = (one: Transaction) => cashMoves(one).reduce((sum, [, amount]) => sum + amount, 0);

function dayAfter(day: string) {
  return new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
}

/**
 * The transactions of all accounts dated to the day on which they count for returns. A broker can list one days after
 * its date, and holdings can be a day behind, so the shares and the cash of an evening say which transactions it has.
 * One that an evening lacks waits for the next. Before the first evening, each counts on its own day.
 */
export function counted<Row extends Transaction>(
  transactions: readonly Row[],
  evenings: ReadonlyMap<string, readonly Evening[]>,
): Row[] {
  const byDate = (a: Row, b: Row) => a.date.localeCompare(b.date);
  const own = transactions.toSorted(byDate);
  const days = new Map<Row, string>();
  for (const [account, rows] of Map.groupBy(own, (one) => one.account)) {
    for (const [one, day] of daysOf(rows, evenings.get(account) ?? [])) days.set(one, day);
  }
  // Those of one day stay in their own order, whichever account waited: a purchase before a split is still before it.
  return own
    .flatMap((one) => {
      const date = days.get(one);
      return date === undefined ? [] : [{ ...one, date }];
    })
    .sort(byDate);
}

/** The day of each transaction of one account. One that the last evening lacks, or that is later, has none yet. */
function daysOf<Row extends Transaction>(transactions: readonly Row[], evenings: readonly Evening[]) {
  let waiting = transactions;
  const days: [Row, string][] = [];
  let before: Evening | undefined;
  for (const evening of evenings.toSorted((a, b) => a.day.localeCompare(b.day))) {
    const due = waiting.filter(({ date }) => date <= evening.day);
    const left = before ? lacking(due, before, evening) : new Set<Row>();
    for (const one of due) {
      // What the evening before lacked counts right after it.
      if (!left.has(one)) days.push([one, before && one.date <= before.day ? dayAfter(before.day) : one.date]);
    }
    waiting = waiting.filter((one) => left.has(one) || one.date > evening.day);
    before = evening;
  }
  return before ? days : waiting.map((one): [Row, string] => [one, one.date]);
}

/** The fewest transactions without which the others explain all shares and the cash. None if nothing explains them. */
function lacking<Row extends Transaction>(due: readonly Row[], before: Evening, evening: Evening): Set<Row> {
  if (!before.shares || !evening.shares || before.cash === null || evening.cash === null) return new Set();
  // The cash of an evening is one sum in dollars. Another currency changes it without a transaction, and what is in one
  // has another worth on another day.
  const foreign = due.some((one) => [one.currency, ...cashMoves(one).map(([of]) => of)].some((of) => of !== 'USD'));
  if (!before.onlyDollars || !evening.onlyDollars || foreign) return new Set();
  const from = { cash: before.cash, shares: before.shares };
  const to = { cash: evening.cash, shares: evening.shares };
  const first = firstOnes(due, from, to);
  return first === due.length ? new Set() : (fewestLeft(due, from, to) ?? new Set(due.slice(first ?? due.length)));
}

/** How many of them, from the oldest on, explain the evening. */
function firstOnes(due: readonly Transaction[], from: Known, to: Known): number | null {
  const shares = new Map(Object.entries(from.shares));
  const wrong = new Set<string>();
  const check = (symbol: string) => {
    if (sharesMatch(to.shares[symbol] ?? 0, shares.get(symbol) ?? 0)) wrong.delete(symbol);
    else wrong.add(symbol);
  };
  for (const symbol of [...shares.keys(), ...Object.keys(to.shares)]) check(symbol);
  let { cash } = from;
  let found = !wrong.size && cashMatches(to.cash, cash) ? 0 : null;
  for (const [index, one] of due.entries()) {
    cash += cashOf(one);
    if (movesShares(one)) {
      shares.set(one.symbol, sharesAfter(one, shares.get(one.symbol) ?? 0));
      check(one.symbol);
    }
    if (!wrong.size && cashMatches(to.cash, cash)) found = index + 1;
  }
  return found;
}

/** Tries every choice, one symbol after the other. Those with the same shares and cash go on as one. */
function fewestLeft<Row extends Transaction>(due: readonly Row[], from: Known, to: Known): Set<Row> | null {
  let ways: Way<Row>[] = [{ shares: 0, cash: from.cash, cost: 0, left: null }];
  // The older ones are left last, if as few others would do.
  const costs = new Map(due.map((one, i) => [one, 1 + (due.length - i) / (due.length * (due.length + 1))]));
  const groups = Map.groupBy(due, (one) => (movesShares(one) ? one.symbol : null));
  const symbols = new Set([null, ...Object.keys(from.shares), ...Object.keys(to.shares), ...groups.keys()]);
  for (const symbol of symbols) {
    const [start, end] = symbol === null ? [0, 0] : [from.shares[symbol] ?? 0, to.shares[symbol] ?? 0];
    ways = ways.map((way) => ({ ...way, shares: start }));
    for (const one of groups.get(symbol) ?? []) {
      const best = new Map<string, Way<Row>>();
      const moved = cashOf(one);
      for (const way of ways) {
        const shares = movesShares(one) ? sharesAfter(one, way.shares) : way.shares;
        const taken = { ...way, shares, cash: way.cash + moved };
        const left = { ...way, cost: way.cost + (costs.get(one) ?? 1), left: { one, more: way.left } };
        for (const next of [taken, left]) {
          const key = `${Math.round(next.shares * 1e7)} ${Math.round(next.cash * 1e4)}`;
          if (next.cost < (best.get(key)?.cost ?? Number.POSITIVE_INFINITY)) best.set(key, next);
        }
      }
      if (best.size > most) return null;
      ways = [...best.values()];
    }
    ways = ways.filter(({ shares }) => sharesMatch(end, shares));
  }
  const [found] = ways.filter(({ cash }) => cashMatches(to.cash, cash)).sort((a, b) => a.cost - b.cost);
  const result = new Set<Row>();
  for (let left = found?.left; left; left = left.more) result.add(left.one);
  return result;
}
