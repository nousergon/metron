import { dayReturn, type PriceRow } from './growth.ts';
import { isPrice } from './prices-now.ts';

export type TradingPrice = PriceRow & {
  high?: number | null;
  low?: number | null;
  volume?: number | null;
};

type Input = { history: readonly TradingPrice[]; index: readonly PriceRow[] };

const volumeDays = 20;

function adjusted(history: Input['history'], base: number) {
  let shares = 1;
  const closes = new Array<number | null>(history.length);
  const volumes = [];
  let rangeHigh: number | null = null;
  let rangeLow: number | null = null;
  let validRange = true;
  let dividends = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const row = history[i];
    if (!row || !Number.isFinite(shares) || shares <= 0) throw new Error('Invalid closing history');
    const priced = isPrice(row.close);
    closes[i] = priced ? row.close / shares : null;
    if (volumes.length < volumeDays) {
      const volume = row.volume == null ? null : row.volume * shares;
      volumes.push(volume !== null && Number.isFinite(volume) && volume >= 0 ? volume : null);
    }
    if (base >= 0 && i > base) {
      const high = row.high ?? row.close;
      const low = row.low ?? row.close;
      if (!priced || !Number.isFinite(high) || high < row.close || !(low > 0 && low <= row.close)) {
        validRange = false;
      }
      rangeHigh = Math.max(rangeHigh ?? -Infinity, high / shares);
      rangeLow = Math.min(rangeLow ?? Infinity, low / shares);
      dividends += (row.dividend ?? 0) / shares;
    }
    shares *= (row.split ?? 1) * (row.spin_off ?? 1);
  }
  return {
    closes,
    volumes: volumes.reverse(),
    rangeHigh: validRange ? rangeHigh : null,
    rangeLow: validRange ? rangeLow : null,
    dividends,
  };
}

function against(values: readonly (number | null)[], count: number) {
  const last = values.at(-1);
  if (last == null || values.length < count) return null;
  let sum = 0;
  for (const value of values.slice(-count)) {
    if (value === null) return null;
    sum += value;
  }
  return sum > 0 ? last / (sum / count) - 1 : null;
}

function strength(closes: number[]) {
  if (closes.length < 15) return null;
  let gains = 0;
  let losses = 0;
  let previous = closes[0];
  if (previous === undefined) return null;
  for (let i = 1; i < closes.length; i++) {
    const close = closes[i];
    if (close === undefined) return null;
    const change = close - previous;
    previous = close;
    const weight = i <= 14 ? 1 : 13 / 14;
    gains = gains * weight + Math.max(change, 0) / 14;
    losses = losses * weight + Math.max(-change, 0) / 14;
  }
  return gains + losses > 0 ? (100 * gains) / (gains + losses) : null;
}

function macd(closes: number[]) {
  const first = closes[0];
  if (first === undefined || closes.length < 35) return null;
  let fast = first;
  let slow = first;
  let signal = 0;
  for (const close of closes) {
    fast += ((close - fast) * 2) / 13;
    slow += ((close - slow) * 2) / 27;
    signal += ((fast - slow - signal) * 2) / 10;
  }
  return fast - slow - signal;
}

function beta({ history, index }: Input) {
  const pairs = [];
  let j = index.length - 1;
  for (let i = history.length - 1; i > 0 && pairs.length < 252; i--) {
    const day = history[i]?.day;
    if (!day) return null;
    while (j > 0 && (index[j]?.day ?? '') > day) j--;
    if (j <= 0) break;
    if (index[j]?.day !== day) continue;
    const x = dayReturn(index, j, true);
    const y = dayReturn(history, i, true);
    if (x === null || y === null) return null;
    pairs.push({ x, y });
  }
  const first = pairs[0];
  if (pairs.length < 126 || pairs.every(({ x }) => x === first?.x)) return null;
  const meanX = pairs.reduce((sum, { x }) => sum + x, 0) / pairs.length;
  const meanY = pairs.reduce((sum, { y }) => sum + y, 0) / pairs.length;
  let covariance = 0;
  let variance = 0;
  for (const { x, y } of pairs) {
    covariance += (x - meanX) * (y - meanY);
    variance += (x - meanX) ** 2;
  }
  return variance > 0 ? covariance / variance : null;
}

export function compounded(history: readonly PriceRow[], base: number) {
  if (base < 0 || base >= history.length - 1) return null;
  let growth = 1;
  for (let i = base + 1; i < history.length; i++) {
    const daily = dayReturn(history, i, true);
    if (daily === null) return null;
    growth *= 1 + daily;
  }
  return growth - 1;
}

export function returnThisYear(history: readonly PriceRow[]) {
  const last = history.at(-1);
  if (!last) return null;
  const previousYear = String(Number(last.day.slice(0, 4)) - 1);
  return compounded(
    history,
    history.findLastIndex(({ day }) => day.startsWith(previousYear)),
  );
}

/** An older month never stands in for the one right before, so a history that begins in this month has no return. */
function returnThisMonth(history: readonly PriceRow[]) {
  const last = history.at(-1);
  if (!last) return null;
  const dayBefore = new Date(Date.parse(`${last.day.slice(0, 7)}-01`) - 86_400_000).toISOString();
  return compounded(
    history,
    history.findLastIndex(({ day }) => day.startsWith(dayBefore.slice(0, 7))),
  );
}

/**
 * Daily histories in date order, through the last close, independent of live quotes. A close of zero or below is a gap
 * of that day.
 */
export function trading({ history, index }: Input) {
  const last = history.at(-1);
  const cutoff = last ? new Date(Date.parse(last.day) - 365 * 86_400_000).toISOString().slice(0, 10) : '';
  const base = history.findLastIndex(({ day }) => day <= cutoff);
  const { closes, volumes, rangeHigh, rangeLow, dividends } = adjusted(history, base);
  const before = closes.at(-21);
  const now = closes.at(-1) ?? null;
  // These two go from one day to the next, so they begin after the newest gap.
  const known = closes.slice(closes.lastIndexOf(null) + 1).filter((close) => close !== null);
  return {
    returnToday: dayReturn(history, history.length - 1, true),
    returnMonth: returnThisMonth(history),
    returnYear: returnThisYear(history),
    returnTwelveMonths: compounded(history, base),
    dividendYield: now !== null && base >= 0 ? dividends / now : null,
    against50: against(closes, 50),
    against200: against(closes, 200),
    rangeLow,
    rangeHigh,
    inRange:
      now !== null && rangeLow !== null && rangeHigh !== null && rangeHigh > rangeLow
        ? (now - rangeLow) / (rangeHigh - rangeLow)
        : null,
    volume: volumes.at(-1) ?? null,
    volumeAgainst20: against(volumes, volumeDays),
    momentum20: now !== null && before ? now / before - 1 : null,
    rsi: strength(known),
    macd: macd(known),
    beta: beta({ history, index }),
  };
}
