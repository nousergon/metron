import { sameShares } from '../../core/broker-lots.ts';
import { dayReturns, indexLine, type PriceRow } from '../../core/growth.ts';
import { positions } from '../../core/lots.ts';
import { monthsBefore } from '../../core/periods.ts';
import { pricesNow } from '../../core/prices-now.ts';
import { ratios } from '../../core/ratios.ts';
import { compounded, returnThisYear } from '../../core/trading.ts';
import { own } from '../../core/values.ts';
import { amount, figure, type Row, ratio, sumFigure } from '../../parts/figures.ts';
import position from '../../parts/position.ts';
import { heading, isDay, valuation, weight } from '../../parts/positions.ts';
import { reportOf } from '../../parts/report.ts';
import todayGroup from '../../parts/today.ts';
import { closedInDollars } from '../../tax/dollars.ts';
import { income } from '../../tax/income.ts';
import { openInDollars } from '../../tax/open-lots.ts';
import type { HoldingProps } from './feature.ts';

/** The only row of the performance that is no percent. */
export const sharpeRow = 'Sharpe ratio (one year)';
export const ranges = { year: 'One year', five: 'Five years', all: 'All' };

// indexLine carries forward the last close on holidays. A malformed row is not a holiday.
function usableHistory(rows: readonly PriceRow[]) {
  return rows.every(
    ({ day, close }, i) => isDay(day) && day > (rows[i - 1]?.day ?? '') && Number.isFinite(close) && close > 0,
  )
    ? rows
    : [];
}

function performance(rows: readonly PriceRow[], end: string) {
  function base(day: string) {
    return rows.findLastIndex((row) => row.day <= day);
  }
  const year = base(monthsBefore(end, 12));
  const start = rows[year];
  const changes = start ? dayReturns({ rows: rows.slice(year) }, { dividends: true }) : [];
  const days = changes.flatMap((change, i) => {
    const row = rows[year + i + 1];
    return row && change !== null ? [{ day: row.day, return: change, index: null }] : [];
  });
  const risk =
    start && days.length && days.length === changes.length
      ? ratios({ start: { day: start.day, index: null }, days })
      : null;
  return {
    'One month': compounded(rows, base(monthsBefore(end, 1))),
    'This year': rows.at(-1)?.day.startsWith(end.slice(0, 4)) ? returnThisYear(rows) : null,
    'One year': compounded(rows, year),
    'Three years': compounded(rows, base(monthsBefore(end, 36))),
    'Five years': compounded(rows, base(monthsBefore(end, 60))),
    'Ten years': compounded(rows, base(monthsBefore(end, 120))),
    'Worst fall (one year)': risk?.worstFall,
    'Volatility (one year)': risk?.volatility,
    [sharpeRow]: risk?.sharpe,
  };
}

/** What is held of one symbol, in one row. */
function together(symbol: string, rows: readonly Row[]) {
  return rows.length > 1 ? heading([position, todayGroup], symbol, rows, null, true) : rows[0];
}

export function calculate(data: Omit<HoldingProps, 'query'>, query: HoldingProps['query']) {
  const { holdings, history, market, portfolio, reports } = data;
  const { today, byAccountRows } = valuation(market, pricesNow(market));
  const held = holdings.filter((one) => one.symbol === query.symbol);
  const trades = portfolio.transactions.filter(
    (one) => 'symbol' in one && one.symbol === query.symbol && one.date <= today,
  );
  const lots = Object.values(portfolio.lots);
  const ofSymbol = (one: { symbol: string }) => one.symbol === query.symbol;
  const openLots = lots.flatMap((one) => one.open.filter(ofSymbol));
  const closedLots = lots.flatMap((one) => one.closed.filter(ofSymbol));
  const unclear = lots.flatMap((one) => one.incomplete.filter((one) => one === query.symbol));
  const symbol = (held[0] ?? openLots[0] ?? closedLots[0])?.symbol ?? unclear[0];
  if (!symbol) return null;
  const sections = byAccountRows(holdings, history, data.freshness);
  const known = sections.every((one) => one.sharesKnown);
  const value = known ? sumFigure(sections.flatMap((one) => one.rows)) : figure(null, 'Shares unavailable.');
  const total = { name: 'Total', value };
  const accounts = sections.flatMap(({ account, rows, stale }) =>
    rows
      .filter((row) => row.price !== undefined && row.name === symbol)
      .map((row) => ({
        ...row,
        name: account,
        stale,
        note: [row.note, stale].filter(Boolean).join(', '),
        weight: weight(row, total),
      })),
  );
  const combined = together(symbol, accounts);
  const note = [...new Set(accounts.map((one) => one.note).filter(Boolean))].join(', ');
  const current: Row | undefined = combined && { ...combined, name: symbol, note, weight: weight(combined, total) };
  if (current && accounts[0]) {
    // What is known of the stock itself is the same in every account.
    const { kind, trading, closeDay } = accounts[0];
    Object.assign(current, { trading, closeDay });
    if (kind !== 'fund') current.company = reportOf({ ...current, kind }, reports, market, today);
  }
  const sector = own(portfolio.securities, symbol)?.sector;
  const others = Map.groupBy(
    sections.flatMap(({ rows }) => rows.filter(({ name }) => name !== symbol && inSector(name))),
    (row) => row.name,
  );
  function inSector(name: string) {
    const one = own(portfolio.securities, name);
    return !!sector && one?.sector === sector && one.kind !== 'fund';
  }
  const peers = [...others].flatMap(([name, rows]) => {
    const row = together(name, rows);
    if (!row || !rows[0]) return [];
    const { kind, trading } = rows[0];
    return { ...row, name, trading, company: reportOf({ ...row, kind }, reports, market, today) };
  });
  peers.sort((a, b) => (amount(b.value) ?? 0) - (amount(a.value) ?? 0));
  const { ratesByDay } = history;
  const open = openLots.flatMap((lot) => {
    const price = accounts.find((one) => one.name === lot.account)?.localPrice;
    // A price in another currency than that of the lot may be that of another listing.
    const priced =
      typeof price === 'number' && held.some((one) => one.account === lot.account && one.currency === lot.currency);
    return openInDollars({
      lots: [lot],
      taxableAccounts: [lot.account],
      prices: priced ? { [symbol]: price } : {},
      ratesByDay,
      day: today,
      withoutHistory: [],
    }).lots;
  });
  const totals = positions({ open: openLots }, today);
  const incomplete =
    unclear.length > 0 ||
    totals.length !== held.length ||
    held.some(({ account, quantity }) => {
      const total = totals.find((row) => row.account === account);
      return !total || !sameShares(total.shares, quantity);
    });
  const dividends = trades.filter((one) => one.kind === 'dividend');
  const paid = (transactions: typeof dividends) => income({ transactions, ratesByDay, taxDeferredAccounts: [] });
  const annual = paid(dividends);
  const recent = paid(dividends.filter((one) => one.date > monthsBefore(today, 12)));
  const amounts = recent.years.map(({ year, dividends }) => ({ name: String(year), value: dividends }));
  const yieldReason = recent.leftOut
    ? 'Missing exchange rate.'
    : !amounts.length
      ? 'No dividends recorded in the last twelve months.'
      : incomplete
        ? 'Incomplete lot history.'
        : (accounts.find((one) => one.stale)?.stale ?? null);
  const yieldShare = yieldReason ? null : ratio(sumFigure(amounts), current?.value);

  const rows = usableHistory(market.histories?.[symbol] ?? []);
  const fund = market.histories?.SPY ?? [];
  const end = rows.at(-1)?.day ?? fund.at(-1)?.day ?? today;
  const spy = usableHistory(fund.filter((row) => row.day <= end));
  const spyEnd = spy.at(-1)?.day;
  const range = query.range === 'all' || query.range === 'five' ? query.range : 'year';
  const from = range === 'all' ? '' : monthsBefore(end, range === 'five' ? 60 : 12);
  const first = rows.findLast((row) => row.day <= from)?.day ?? rows[0]?.day ?? end;
  const days = rows.filter((row) => row.day >= first).map((row) => row.day);
  function line(name: string, prices: readonly PriceRow[]) {
    const index = prices.map(({ dividend, ...price }) => price);
    return { name, points: indexLine({ index, days }).line };
  }
  const events = new Map<string, { day: string; label: string; above: boolean }>();
  for (const { kind, date } of trades) {
    if (date < first || date > end || !['buy', 'reinvest', 'sell'].includes(kind)) continue;
    const above = kind === 'sell';
    const label = above ? 'Sale' : 'Purchase';
    events.set(date + label, { day: date, label, above });
  }
  const ownReturns = performance(rows, end);
  const index = performance(spy, end);
  const [year, indexYear] = [ownReturns['One year'], index['One year']];
  return {
    symbol,
    position: current,
    /** This stock and the others of its sector that are held, the largest first. */
    sector: sector && current && inSector(symbol) && peers.length ? { name: sector, rows: [current, ...peers] } : null,
    accounts,
    open,
    incomplete,
    // Shares that are gone without a known sale make the history incomplete.
    sold: closedInDollars(
      closedLots.filter((one): one is typeof one & { closed: string } => one.closed !== null),
      ratesByDay,
    ),
    annual,
    yieldShare,
    yieldReason,
    range,
    events: [...events.values()],
    lines: days.length ? [line(symbol, rows), line('SPY', spy)] : [],
    end,
    performance: ownReturns,
    spyEnd,
    spy: index,
    lead:
      spyEnd !== end
        ? figure(null, `SPY has no close of ${end}.`)
        : figure(year !== null && indexYear !== null ? year - indexYear : null, 'Insufficient price history.'),
  };
}
