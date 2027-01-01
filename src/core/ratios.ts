/** Risk figures of a list of daily returns, and how they compare with an index. */

export type RatioDay = {
  day: string;
  return: number;
  index: number | null;
};

export type RatioInput = {
  start: { day: string; index: number | null };
  days: RatioDay[];
};

type RiskFigures = {
  volatility: number | null;
  sharpe: number | null;
  sortino: number | null;
  worstFall: number;
  worstTail: number;
  sharpeProbability: number | null;
};

export type RollingFigures = RiskFigures & { day: string };

export type Ratios = RiskFigures & {
  index: number | null;
  overIndex: number | null;
  rollingCount: number;
  rollingLast: RollingFigures | null;
  rolling: RollingFigures[];
};

const DAY_MS = 86_400_000;
const YEAR_DAYS = 365.25;
export const MIN_DAYS = 30;
const MIN_RETURNS_FOR_PROBABILITY = 30;
export const ROLLING_FROM = 20;
export const ROLLING_WINDOW = 63;

/** Days from one calendar day to another, without reading a clock. */
export function calendarDays(from: string, to: string): number {
  return (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS;
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Sample standard deviation, divided by n - 1. */
function standardDeviation(values: number[], average: number): number {
  // Equal values can have a mean that is off by rounding, which would leave a tiny deviation instead of none.
  if (values.every((value) => value === values[0])) return 0;
  const squares = values.reduce((sum, value) => sum + (value - average) ** 2, 0);
  return Math.sqrt(squares / (values.length - 1));
}

function worstFallOf(returns: number[]): number {
  let level = 1;
  let highest = 1;
  let worst = 0;
  for (const value of returns) {
    level *= 1 + value;
    highest = Math.max(highest, level);
    worst = Math.min(worst, level / highest - 1);
  }
  return worst;
}

function worstTailOf(returns: number[]): number {
  if (returns.length === 0) return 0;
  // A gain is a loss below zero, so it never reaches the limit.
  const losses = returns.map((value) => -value).sort((a, b) => a - b);
  const place = 0.95 * (losses.length - 1);
  const lower = Math.floor(place);
  const upper = Math.ceil(place);
  const low = losses[lower] ?? 0;
  const high = losses[upper] ?? low;
  const limit = Math.max(0, low + (high - low) * (place - lower));
  const tail = losses.filter((loss) => loss >= limit);
  if (tail.length === 0) return 0;
  const value = -mean(tail);
  return value === 0 ? 0 : value;
}

/** The normal distribution, with enough digits for the probability. */
function erfSeries(x: number): number {
  let term = x;
  let sum = x;
  const x2 = x * x;
  for (let k = 1; k < 1000; k++) {
    term *= -x2 / k;
    const add = term / (2 * k + 1);
    sum += add;
    if (Math.abs(add) <= 1e-18 * Math.abs(sum)) break;
  }
  return (2 / Math.sqrt(Math.PI)) * sum;
}

/** Continued fraction for erfc, for x at least 1.5. */
function erfcContinued(x: number): number {
  const tiny = 1e-300;
  let f = x;
  let c = f;
  let d = 0;
  for (let i = 1; i < 1000; i++) {
    const a = i / 2;
    d = x + a * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = x + a / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = c * d;
    f *= delta;
    if (Math.abs(delta - 1) < 1e-16) break;
  }
  return Math.exp(-x * x) / Math.sqrt(Math.PI) / f;
}

/** 1 - erf(x), without taking a small result as the difference of two numbers near 1. */
function erfc(x: number): number {
  if (x >= 1.5) return erfcContinued(x);
  if (x <= -1.5) return 2 - erfcContinued(-x);
  return 1 - erfSeries(x);
}

function normalCdf(x: number): number {
  return 0.5 * erfc(-x / Math.SQRT2);
}

function sharpeProbabilityOf(returns: number[], average: number, deviation: number): number | null {
  const n = returns.length;
  if (n < MIN_RETURNS_FOR_PROBABILITY || deviation === 0) return null;
  const s = average / deviation;
  const populationDeviation = Math.sqrt(returns.reduce((sum, value) => sum + (value - average) ** 2, 0) / n);
  let skew = 0;
  let kurtosis = 0;
  for (const value of returns) {
    const z = (value - average) / populationDeviation;
    const z2 = z * z;
    skew += z2 * z;
    kurtosis += z2 * z2;
  }
  skew /= n;
  kurtosis /= n;
  const under = 1 - skew * s + ((kurtosis - 1) / 4) * s * s;
  if (under <= 0) return 0.5;
  return normalCdf((s * Math.sqrt(n - 1)) / Math.sqrt(under));
}

function figuresOf(returns: number[], days: number): RiskFigures {
  const worstFall = worstFallOf(returns);
  const worstTail = worstTailOf(returns);
  if (days < MIN_DAYS || returns.length === 0) {
    return {
      volatility: null,
      sharpe: null,
      sortino: null,
      worstFall,
      worstTail,
      sharpeProbability: null,
    };
  }
  const n = returns.length;
  const average = mean(returns);
  const deviation = standardDeviation(returns, average);
  const periods = n / (days / YEAR_DAYS);
  const rootPeriods = Math.sqrt(periods);
  // One return has no spread to measure.
  const volatility = n < 2 ? null : deviation * rootPeriods;
  const sharpe = deviation === 0 ? null : (average / deviation) * rootPeriods;
  const down = Math.sqrt(returns.reduce((sum, value) => sum + (value < 0 ? value * value : 0), 0) / n);
  const sortino = down === 0 ? null : (average / down) * rootPeriods;
  const sharpeProbability = sharpeProbabilityOf(returns, average, deviation);
  return { volatility, sharpe, sortino, worstFall, worstTail, sharpeProbability };
}

/** Risk figures of the daily returns, and the rolling ones. */
export function ratios(input: RatioInput): Ratios {
  const { start, days } = input;
  const returns = days.map((day) => day.return);
  const lastDay = days[days.length - 1]?.day;
  const totalDays = lastDay === undefined ? 0 : calendarDays(start.day, lastDay);
  const overall = figuresOf(returns, totalDays);

  const closes: number[] = [];
  if (start.index !== null) closes.push(start.index);
  for (const day of days) {
    if (day.index !== null) closes.push(day.index);
  }
  const firstClose = closes[0];
  const lastClose = closes[closes.length - 1];
  const index =
    firstClose === undefined || lastClose === undefined || firstClose === 0 ? null : lastClose / firstClose - 1;
  const compounded = returns.reduce((product, value) => product * (1 + value), 1) - 1;
  const overIndex = index === null ? null : compounded - index;

  const rolling: RollingFigures[] = [];
  for (let i = ROLLING_FROM - 1; i < days.length; i++) {
    const currentDay = days[i]?.day;
    if (currentDay === undefined) continue;
    const from = Math.max(0, i - (ROLLING_WINDOW - 1));
    const previousDay = from === 0 ? start.day : days[from - 1]?.day;
    if (previousDay === undefined) continue;
    const windowDays = calendarDays(previousDay, currentDay);
    if (windowDays < MIN_DAYS) continue;
    const windowReturns = returns.slice(from, i + 1);
    rolling.push({ day: currentDay, ...figuresOf(windowReturns, windowDays) });
  }

  return {
    ...overall,
    index,
    overIndex,
    rollingCount: rolling.length,
    rollingLast: rolling[rolling.length - 1] ?? null,
    rolling,
  };
}
