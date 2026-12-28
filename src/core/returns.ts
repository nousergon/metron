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
const RATE_LOW = -0.9999;
const RATE_HIGH = 100;
const NEWTON_START = 0.1;
const NEWTON_TOLERANCE = 1e-7;
const SUM_PART = 1e-6;
const DAY_PART = 1e-9;
/** A sum this small a part of its own terms is zero up to rounding. */
const ROUNDING_PART = 1e-12;

function daysBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / DAY_MS;
}

/** A payment, `time` years after the first one. */
interface Payment {
  amount: number;
  time: number;
}

/** The sign of the discounted sum, 0 if it is zero up to rounding, `null` out of range. */
function signAt(payments: Payment[], rate: number): number | null {
  let sum = 0;
  let size = 0;
  for (const payment of payments) {
    const term = payment.amount / (1 + rate) ** payment.time;
    sum += term;
    size += Math.abs(term);
  }
  if (!Number.isFinite(size)) return null;
  return Math.abs(sum) <= size * ROUNDING_PART ? 0 : Math.sign(sum);
}

/**
 * The payments of the slope of the discounted sum times `(1 + rate)^cut`, with `cut` at the first change of sign.
 * They have at least one change of sign less. `null` if there is no change of sign.
 */
function slopeOf(payments: Payment[]): Payment[] | null {
  let cut: number | null = null;
  let before: Payment | undefined;
  for (const payment of payments) {
    if (before && Math.sign(before.amount) !== Math.sign(payment.amount)) {
      cut = (before.time + payment.time) / 2;
      break;
    }
    before = payment;
  }
  if (cut === null) return null;

  // Only the zeros matter, so the size is brought back to 1, before multiplying: it would run out of range.
  const largest = payments.reduce((most, one) => Math.max(most, Math.abs(one.amount)), 0);
  const slope = payments.map((one) => ({ amount: (one.amount / largest) * (cut - one.time), time: one.time }));
  // An amount too small for the computer has no sign, and would count as a change of sign for ever.
  return slope.filter((one) => one.amount !== 0);
}

/**
 * Every rate in the range at which the discounted sum is zero, lowest first; `null` out of range.
 * `payments` are in the order of their time. Times `(1 + rate)^cut`, the sum only rises or only falls between the
 * `turns`, the zeros of its slope.
 */
function ratesBetween(payments: Payment[], turns: number[]): number[] | null {
  const marks: { rate: number; sign: number }[] = [];
  for (const rate of [RATE_LOW, ...turns, RATE_HIGH]) {
    const sign = signAt(payments, rate);
    if (sign === null) return null;
    marks.push({ rate, sign });
  }

  const rates: number[] = [];
  for (const [index, mark] of marks.entries()) {
    if (mark.sign === 0) rates.push(mark.rate);
    const next = marks[index + 1];
    if (!next || mark.sign * next.sign >= 0) continue;
    let low = mark.rate;
    let high = next.rate;
    for (let round = 0; round < 200; round++) {
      const middle = (low + high) / 2;
      if (middle === low || middle === high) break;
      const sign = signAt(payments, middle);
      if (sign === null) return null;
      if (sign === 0) {
        low = high = middle;
        break;
      }
      if (sign === mark.sign) low = middle;
      else high = middle;
    }
    rates.push((low + high) / 2);
  }
  return rates;
}

/** As `ratesBetween`, with the turns found from slope to slope: a loop, as payments can change sign very often. */
function allRates(payments: Payment[]): number[] | null {
  const slopes = [payments];
  for (let next = slopeOf(payments); next; next = slopeOf(next)) slopes.push(next);

  // The last has no change of sign, so no rate.
  let rates: number[] = [];
  for (let index = slopes.length - 2; index >= 0; index--) {
    const found = ratesBetween(slopes[index] as Payment[], rates);
    if (!found) return null;
    rates = found;
  }
  return rates;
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
    .filter((one) => one.amount !== 0 && Math.abs(one.amount) >= one.largest * DAY_PART)
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const hasIn = paid.some((one) => one.amount < 0);
  const hasOut = paid.some((one) => one.amount > 0);
  const first = paid[0];
  if (!first || !hasIn || !hasOut) return { perYear: null };

  const payments = paid.map((one) => ({
    amount: one.amount,
    time: daysBetween(first.day, one.day) / 365,
  }));
  if (payments.some((one) => !Number.isFinite(one.time))) return { perYear: null };
  const gross = payments.reduce((total, one) => total + Math.abs(one.amount), 0);
  if (!Number.isFinite(gross) || !(gross > 0)) return { perYear: null };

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

  const acceptable = (rate: number): boolean => {
    if (rate < RATE_LOW || rate > RATE_HIGH) return false;
    const value = sumAt(rate);
    if (value === null || !(Math.abs(value.sum) < SUM_PART * gross)) return false;
    const width = 1e-6 * (1 + rate);
    const below = sumAt(rate - width);
    const above = sumAt(rate + width);
    if (!below || !above) return false;
    return Math.sign(below.sum) !== Math.sign(above.sum) || below.sum === 0 || above.sum === 0;
  };

  let candidate: number | null = null;
  let rate = NEWTON_START;
  for (let round = 0; round < 100; round++) {
    const value = sumAt(rate);
    if (!value) break;
    if (Math.abs(value.sum) < NEWTON_TOLERANCE) {
      candidate = rate;
      break;
    }
    if (!Number.isFinite(value.slope) || value.slope === 0) break;
    const step = value.sum / value.slope;
    let next = rate - step;
    if (next <= -1) next = (rate - 1) / 2;
    if (!Number.isFinite(next)) break;
    rate = next;
    if (Math.abs(step) < NEWTON_TOLERANCE) {
      candidate = rate;
      break;
    }
  }
  if (candidate !== null && acceptable(candidate)) return { perYear: candidate };

  // Of several rates, the one nearest to where Newton's method starts.
  const fitting = (allRates(payments) ?? []).filter(acceptable);
  fitting.sort((a, b) => Math.abs(a - NEWTON_START) - Math.abs(b - NEWTON_START));
  return { perYear: fitting[0] ?? null };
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
    moneyWeightedPerYear: days < 30 ? null : rate,
    netFlow,
    gain,
  };
}
