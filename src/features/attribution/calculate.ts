import { span } from '../../attribution/span.ts';
import { rateOn } from '../../core/account-return.ts';
import { dayReturns, type PriceRow } from '../../core/growth.ts';
import { periods } from '../../core/periods.ts';
import { own } from '../../core/values.ts';
import { sectorFunds } from '../../data/sample.ts';
import { figure } from '../../parts/figures.ts';
import { marketDate } from '../../parts/positions.ts';
import type { AttributionProps } from './feature.ts';

export const spans = { month: 'This month', year: 'This year', twelveMonths: 'Twelve months' };
export const defaultSpan = 'month';

/** The change of the price between two closes, with its splits and without dividends. */
function change(rows: readonly PriceRow[], from: string, to: string) {
  const [first, last] = [from, to].map((day) => rows.findIndex((one) => one.day === day));
  if (first === undefined || last === undefined || first < 0 || last < 0) return null;
  let value = 1;
  for (const one of dayReturns({ rows: rows.slice(first, last + 1) }, { dividends: false })) {
    if (one === null) return null;
    value *= 1 + one;
  }
  return value - 1;
}

function compared({ portfolio, market }: Omit<AttributionProps, 'query'>, from: string, to: string) {
  const { ratesByDay, securities, sectorMembers: members } = portfolio;
  const rows = (symbol: string) => own(market.histories, symbol) ?? [];
  const indexReturn = change(market.indexHistory ?? [], from, to);
  const sectorReturns = Object.fromEntries(sectorFunds.map(({ symbol }) => [symbol, change(rows(symbol), from, to)]));
  const missing = sectorFunds.flatMap(({ symbol, name }) =>
    sectorReturns[symbol] === null ? [`${name} (${symbol})`] : [],
  );
  if (indexReturn === null) missing.unshift('S&P 500 (SPY)');

  const currencies = new Map<string, string>();
  for (const one of [...portfolio.transactions, ...portfolio.holdings]) {
    if ('quantity' in one) currencies.set(one.symbol, one.currency);
  }
  const evening = portfolio.observations?.find(({ day }) => day === from);
  const withoutValue: string[] = [];
  const holdings = Object.entries(evening?.shares ?? {}).flatMap(([symbol, quantity]) => {
    if (!quantity) return [];
    const close = rows(symbol).find(({ day }) => day === from)?.close;
    const currency = currencies.get(symbol) ?? '';
    const [before, after] = [from, to].map((day) => rateOn(ratesByDay, currency, day));
    if (!close || close < 0 || !before) {
      withoutValue.push(symbol);
      return [];
    }
    const result = change(rows(symbol), from, to);
    const { kind = '', sector = null } = own(securities, symbol) ?? {};
    return {
      symbol,
      kind,
      sector,
      value: quantity * close * before,
      return: result !== null && after ? ((1 + result) * after) / before - 1 : null,
    };
  });
  const result =
    missing.length || indexReturn === null || !members ? null : span({ holdings, members, sectorReturns, indexReturn });
  // The evening had a broker's value for some that have no close. What still has none there makes the part smaller.
  const valued = holdings.reduce((sum, { value }) => sum + value, 0);
  const covered = result && (result.covered * valued) / Math.max(valued, evening?.holdings ?? 0);
  const counted = (result?.stocks ?? []).flatMap(({ symbol, points }) => {
    const one = holdings.find((holding) => holding.symbol === symbol);
    return one && one.return !== null ? [{ symbol, value: one.value, return: one.return, points }] : [];
  });
  const whole = counted.reduce((sum, { value }) => sum + value, 0);
  const stocks = counted.map(({ value, ...one }) => ({ ...one, share: value / whole }));
  return { missing, withoutValue, held: holdings.length + withoutValue.length, covered, result, stocks };
}

export function calculate(data: Omit<AttributionProps, 'query'>, chosen: keyof typeof spans = defaultSpan) {
  const { portfolio, market } = data;
  const today = marketDate.format(new Date(market.now));
  // Only an evening after a day of trading has both the shares and the prices.
  const evenings = new Set(portfolio.observations?.map(({ day }) => day));
  const days = (market.indexHistory ?? []).flatMap(({ day }) => (evenings.has(day) && day <= today ? [day] : []));
  const period = periods({ days, today })[chosen];
  const members = !!portfolio.sectorMembers;
  const { result, ...rest } =
    members && period
      ? compared(data, period.from, period.to)
      : { missing: [], withoutValue: [], held: 0, covered: null, result: null, stocks: [] };
  const sectors = (result?.sectors ?? []).map((one) => ({
    name: one.sector,
    ours: one.ours,
    theirs: one.theirs,
    ourReturn: figure(one.ourReturn, 'None held.'),
    theirReturn: figure(one.theirReturn, 'Not in the index.'),
    bySectors: one.allocation,
    byStocks: one.selection + one.interaction,
  }));
  const total = result && {
    name: 'Total',
    ours: sectors.reduce((sum, one) => sum + one.ours, 0),
    theirs: sectors.reduce((sum, one) => sum + one.theirs, 0),
    ourReturn: result.portfolio,
    theirReturn: result.index,
    bySectors: result.bySectors,
    byStocks: result.byStocks,
  };
  const { missing, held } = rest;
  let reason: string | null = null;
  if (!members) reason = "There are no figures, because there is no list of the index's members.";
  else if (!period) reason = 'There are no figures, because there are no two evenings after days of trading.';
  else if (missing.length) {
    reason = `There are no figures, because these have no price for each day from ${period.from} to ${period.to}: ${missing.join(', ')}.`;
  } else if (!held) reason = `No holdings on ${period.from}.`;
  else if (!result) {
    reason = `There are no figures from ${period.from} to ${period.to}. They need a stock with a sector and prices, no share that was sold short, and a sector for each member of the index.`;
  }
  return { period, ...rest, result, reason, sectors, total };
}

export type Sector = ReturnType<typeof calculate>['sectors'][number];
export type Stock = ReturnType<typeof calculate>['stocks'][number];
