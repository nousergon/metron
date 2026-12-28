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

function daysBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / DAY_MS;
}

/** The rate at which the dated payments are worth nothing today. */
export function yearlyRate(flows: Flow[]): { perYear: number | null } {
  // Payments of one day count as their sum: two that cancel would otherwise pass any rate for a root.
  const byDay = new Map<string, number>();
  for (const one of flows) byDay.set(one.day, (byDay.get(one.day) ?? 0) + one.amount);
  // A day that sums to zero is no payment: counted as the first one, it lets a huge rate pass for a root.
  const paid = Array.from(byDay, ([day, amount]) => ({ day, amount })).filter((one) => one.amount !== 0);
  const hasIn = paid.some((one) => one.amount < 0);
  const hasOut = paid.some((one) => one.amount > 0);
  const first = paid[0];
  if (!first || !hasIn || !hasOut) return { perYear: null };

  const payments = paid.map((one) => ({
    amount: one.amount,
    time: daysBetween(first.day, one.day) / 365,
  }));

  const sumAt = (rate: number): { sum: number; slope: number } | null => {
    const base = 1 + rate;
    if (!(base > 0)) return null;
    let sum = 0;
    let slope = 0;
    for (const payment of payments) {
      const term = payment.amount / base ** payment.time;
      if (!Number.isFinite(term)) return null;
      sum += term;
      slope -= (payment.time * term) / base;
    }
    if (!Number.isFinite(sum) || !Number.isFinite(slope)) return null;
    return { sum, slope };
  };

  let rate = 0.1;
  for (let round = 0; round < 100; round++) {
    const value = sumAt(rate);
    if (!value) return { perYear: null };
    if (Math.abs(value.sum) < 1e-7) return { perYear: rate };
    if (!Number.isFinite(value.slope) || value.slope === 0) break;
    const step = value.sum / value.slope;
    let next = rate - step;
    if (next <= -1) next = (rate - 1) / 2;
    if (!Number.isFinite(next)) return { perYear: null };
    rate = next;
    if (Math.abs(step) < 1e-7) return { perYear: rate };
  }

  let low = -0.9999;
  let high = 100;
  const lowValue = sumAt(low);
  const highValue = sumAt(high);
  if (!lowValue || !highValue) return { perYear: null };
  if (lowValue.sum === 0) return { perYear: low };
  if (highValue.sum === 0) return { perYear: high };
  if (Math.sign(lowValue.sum) === Math.sign(highValue.sum)) return { perYear: null };

  for (let round = 0; round < 200; round++) {
    const middle = (low + high) / 2;
    if (middle === low || middle === high) break;
    const value = sumAt(middle);
    if (!value) return { perYear: null };
    if (Math.abs(value.sum) < 1e-7) return { perYear: middle };
    if (Math.sign(value.sum) === Math.sign(lowValue.sum)) low = middle;
    else high = middle;
  }
  return { perYear: (low + high) / 2 };
}

function perYear(value: number | null, days: number): number | null {
  if (value === null || days < 30) return null;
  const base = 1 + value;
  if (!(base > 0)) return null;
  const result = base ** (365 / days) - 1;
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
  for (const [index, point] of points.entries()) {
    if (index === 0) continue;
    const before = points[index - 1];
    if (before && before.value > 0) {
      daily.push((point.value - point.flow) / before.value - 1);
    }
  }

  let growth = 1;
  for (const one of daily) growth *= 1 + one;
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
    timeWeightedPerYear: perYear(timeWeighted, days),
    moneyWeighted,
    moneyWeightedPerYear: perYear(moneyWeighted, days),
    netFlow,
    gain,
  };
}
