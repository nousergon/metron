import { rateOn } from '../../core/account-return.ts';
import { indexLine, type PriceRow } from '../../core/growth.ts';
import { pricesNow } from '../../core/prices-now.ts';
import { own, values } from '../../core/values.ts';
import { factorFunds } from '../../data/sample.ts';
import { marketDate, staleShares } from '../../parts/positions.ts';
import { risk } from '../../risk/calculate.ts';
import type { RiskProps } from './feature.ts';

export const tradingDays = 252;
/** A larger part of the value than this is no detail, so the page begins with it. */
export const mostLeftOut = 0.2;

/** The return of each day in dollars, with dividends, or null if any day has no price or no rate. */
function returns(rows: readonly PriceRow[], days: readonly string[], rate: (day: string) => number | null) {
  const priced = new Set(rows.flatMap(({ day, close }) => (close > 0 ? [day] : [])));
  if (!days.every((day) => priced.has(day))) return null;
  let line: ReturnType<typeof indexLine>['line'];
  try {
    // Price rows between two of the days, as of another exchange's calendar, still bring their splits and dividends.
    line = indexLine({ index: rows, days }).line;
  } catch {
    return null;
  }
  const values = line.map(({ day, value }) => (value ?? NaN) * (rate(day) ?? NaN));
  const changes = values.slice(1).map((value, i) => value / (values[i] ?? NaN) - 1);
  return changes.every(Number.isFinite) ? changes : null;
}

export function calculate({ holdings, market, history, freshness }: Omit<RiskProps, 'query'>) {
  const index = market.indexHistory ?? [];
  const days = index.slice(-tradingDays - 1).map(({ day }) => day);
  const dollars = () => 1;

  const benchmark = days.length > tradingDays ? returns(index, days, dollars) : null;
  const missing = benchmark ? [] : ['S&P 500 (SPY)'];
  const factors: Record<string, number[]> = benchmark ? { Market: benchmark } : {};
  for (const { symbol, name } of factorFunds) {
    const fund = benchmark && returns(market.histories?.[symbol] ?? [], days, dollars);
    if (fund) factors[name] = fund.map((one, i) => one - (benchmark[i] ?? NaN));
    else if (benchmark) missing.push(`${name} (${symbol})`);
  }

  const { prices: quotes } = pricesNow(market);
  const valued = values({ holdings, closes: market.closes, rates: market.rates, quotes }).holdings;
  const rows = valued.map(({ symbol, price, value }, i) => ({
    symbol,
    currency: holdings[i]?.currency ?? '',
    value: price && Number.isFinite(value) ? value : null,
  }));
  const counted: Record<string, number[]> = {};
  const weights: Record<string, number> = {};
  const withoutValue: string[] = [];
  const withoutPrices: string[] = [];
  let all = 0;
  let left = 0;
  for (const [symbol, held] of Map.groupBy(rows, (row) => row.symbol)) {
    // Shares of one symbol in several accounts are one holding.
    const value = held.reduce<number | null>(
      (sum, one) => (sum === null || one.value === null ? null : sum + one.value),
      0,
    );
    if (value === null) {
      withoutValue.push(symbol);
      continue;
    }
    all += Math.abs(value);
    const currency = held[0]?.currency ?? '';
    const daily = returns(market.histories?.[symbol] ?? [], days, (day) => rateOn(history.ratesByDay, currency, day));
    if (daily) {
      counted[symbol] = daily;
      weights[symbol] = value;
    } else {
      withoutPrices.push(symbol);
      left += Math.abs(value);
    }
  }
  const result = missing.length ? null : risk({ holdings: counted, factors, weights });
  const whole = Object.values(weights).reduce((sum, one) => sum + one, 0);
  const brings = Object.entries(result?.holdings ?? {}).map(([symbol, { share, market }]) => ({
    symbol,
    ofValue: (weights[symbol] ?? NaN) / whole,
    ofRisk: share,
    market,
  }));
  let reason = result ? null : 'There are no figures, because no holding is left to measure.';
  if (missing.length) {
    reason = `There are no figures, because these have no price on each of the last ${tradingDays} trading days: ${missing.join(', ')}.`;
  }
  if (!holdings.length) reason = 'No holdings.';
  const accounts = Object.keys(history.recorded ?? history.accounts);
  const staleDay = staleShares(freshness, marketDate.format(new Date(market.now)));
  return {
    from: days[1],
    to: days.at(-1),
    missing,
    // A list of the shares that never came whole is no list at all.
    withoutShares: accounts.filter((account) => own(freshness.sharesAsOf, account) === undefined),
    stale: accounts.flatMap((account) => {
      const day = staleDay(account);
      return day ? [`${account} (${day})`] : [];
    }),
    withoutValue,
    withoutPrices,
    leftOutShare: all === 0 ? 0 : left / all,
    result: holdings.length ? result : null,
    holdings: brings.sort((a, b) => b.ofRisk - a.ofRisk),
    /** Why there is no result. */
    reason,
  };
}

export type Brings = ReturnType<typeof calculate>['holdings'][number];
