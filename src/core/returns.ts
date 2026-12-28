/** A dated payment. Money in is negative, money out is positive. */
export interface Flow {
  day: string;
  amount: number;
}

/** A day's value at the close, after that day's flow. */
export interface Point {
  day: string;
  value: number;
  flow: number;
}

/** The result of `returns`. */
export interface Returns {
  daily: number[];
  timeWeighted: number | null;
  timeWeightedPerYear: number | null;
  moneyWeighted: number | null;
  moneyWeightedPerYear: number | null;
  netFlow: number;
  gain: number;
}

const DAY_MS = 86_400_000;
// A day's sum is zero if this many times it is still below the day's largest payment.
// Multiplying by it is safe at the cutoff: `largest * 1e-9` can round up past a sum that is exactly there.
const DAY_PARTS = 1e9;
const RATE_LOW = 0.0001;
const RATE_HIGH = 101;
const RATE_POINTS = 1001;
const HALVINGS = 100;
const NEAREST_RATE = 0.1;

function daysBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / DAY_MS;
}

/** A payment, `time` years after the first one. */
interface Payment {
  amount: number;
  time: number;
}

/** The rate at which the dated payments are worth nothing today. */
export function yearlyRate(flows: Flow[]): { perYear: number | null } {
  // Payments of one day count as their sum: two that cancel would otherwise pass any rate for a root.
  const byDay = new Map<string, { amount: number; largest: number }>();
  for (const one of flows) {
    if (!Number.isFinite(one.amount)) return { perYear: null };
    const day = byDay.get(one.day);
    const amount = (day?.amount ?? 0) + one.amount;
    const largest = Math.max(day?.largest ?? 0, Math.abs(one.amount));
    byDay.set(one.day, { amount, largest });
  }
  // A day that sums to zero is no payment: counted as the first one, it lets a huge rate pass for a root.
  const paid = Array.from(byDay, ([day, { amount, largest }]) => ({ day, amount, largest }))
    .filter((one) => one.amount !== 0 && Math.abs(one.amount) * DAY_PARTS >= one.largest)
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const hasIn = paid.some((one) => one.amount < 0);
  const hasOut = paid.some((one) => one.amount > 0);
  const first = paid[0];
  if (!first || !hasIn || !hasOut) return { perYear: null };

  const payments: Payment[] = paid.map((one) => ({
    amount: one.amount,
    time: daysBetween(first.day, one.day) / 365,
  }));
  if (payments.some((one) => !Number.isFinite(one.time))) return { perYear: null };

  const sumAt = (u: number): number | null => {
    let sum = 0;
    for (const payment of payments) {
      const term = payment.amount * Math.exp(-u * payment.time);
      if (!Number.isFinite(term)) return null;
      sum += term;
      if (!Number.isFinite(sum)) return null;
    }
    return sum;
  };

  const low = Math.log(RATE_LOW);
  const high = Math.log(RATE_HIGH);
  const sums: number[] = [];
  for (let index = 0; index < RATE_POINTS; index++) {
    const u = low + ((high - low) * index) / (RATE_POINTS - 1);
    const sum = sumAt(u);
    if (sum === null) return { perYear: null };
    sums.push(sum);
  }

  const found: number[] = [];
  for (let index = 0; index < sums.length; index++) {
    const sum = sums[index] as number;
    const u = low + ((high - low) * index) / (RATE_POINTS - 1);
    if (sum === 0) found.push(u);
    const next = sums[index + 1];
    if (next === undefined || sum === 0 || next === 0 || Math.sign(sum) === Math.sign(next)) continue;
    let lo = u;
    let hi = low + ((high - low) * (index + 1)) / (RATE_POINTS - 1);
    const sign = Math.sign(sum);
    for (let round = 0; round < HALVINGS; round++) {
      const middle = (lo + hi) / 2;
      const at = sumAt(middle);
      if (at === null) return { perYear: null };
      if (at === 0) {
        lo = middle;
        hi = middle;
        break;
      }
      if (Math.sign(at) === sign) lo = middle;
      else hi = middle;
    }
    found.push((lo + hi) / 2);
  }

  if (found.length === 0) return { perYear: null };
  const rates = found.map((u) => Math.exp(u) - 1);
  rates.sort((a, b) => Math.abs(a - NEAREST_RATE) - Math.abs(b - NEAREST_RATE));
  const rate = rates[0];
  return { perYear: rate !== undefined && Number.isFinite(rate) ? rate : null };
}

/** `logGrowth` is the logarithm of what one became: as a return it can round to -1. */
function perYear(logGrowth: number, days: number): number | null {
  if (days < 30 || logGrowth === -Infinity) return null;
  const result = Math.expm1((logGrowth * 365) / days);
  return Number.isFinite(result) ? result : null;
}

/** The returns of a row of daily values. */
export function returns(points: Point[]): Returns {
  const first = points[0];
  const last = points.at(-1);
  if (points.length < 2 || !first || !last) {
    return {
      daily: [],
      timeWeighted: null,
      timeWeightedPerYear: null,
      moneyWeighted: null,
      moneyWeightedPerYear: null,
      netFlow: 0,
      gain: 0,
    };
  }

  const daily: number[] = [];
  let growth = 1;
  // Kept beside the product, which can round to 0 although not everything was lost.
  let logGrowth = 0;
  let belowZero = false;
  for (const [index, point] of points.entries()) {
    if (index === 0) continue;
    const before = points[index - 1];
    if (before && before.value > 0) {
      const factor = (point.value - point.flow) / before.value;
      daily.push(factor - 1);
      growth *= factor;
      logGrowth += Math.log(Math.abs(factor));
      if (factor < 0) belowZero = !belowZero;
    }
  }
  const timeWeighted = growth - 1;

  let netFlow = 0;
  for (const point of points.slice(1)) netFlow += point.flow;

  const days = daysBetween(first.day, last.day);
  const gain = last.value - first.value - netFlow;

  const flows: Flow[] = [{ day: first.day, amount: -first.value }];
  for (const point of points.slice(1)) {
    flows.push({ day: point.day, amount: -point.flow });
  }
  flows.push({ day: last.day, amount: last.value });

  const rate = yearlyRate(flows).perYear;
  const overPeriod = rate === null ? null : (1 + rate) ** (days / 365) - 1;
  // A high rate over a long period can run out of range.
  const moneyWeighted = Number.isFinite(overPeriod) ? overPeriod : null;

  return {
    daily,
    timeWeighted,
    timeWeightedPerYear: belowZero ? null : perYear(logGrowth, days),
    moneyWeighted,
    moneyWeightedPerYear: days < 30 ? null : rate,
    netFlow,
    gain,
  };
}
