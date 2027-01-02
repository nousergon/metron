import { type PricesNowInput, pricesNow } from '../../core/prices-now.ts';
import type { PeriodResult } from '../../core/results.ts';
import { tradingDays } from '../../core/trading-days.ts';
import { own, type ValuesInput } from '../../core/values.ts';
import { indexFunds } from '../../data/sample.ts';
import { betweenEvenings } from '../../parts/between-evenings.ts';
import { amount, figure, missingRow, type Row, ratio, sumFigure } from '../../parts/figures.ts';
import { heading as aggregate, type Security, valuation, weight } from '../../parts/positions.ts';
import { type Reports, reportOf } from '../../parts/report.ts';
import { type History, incompleteHistory, spans, spanTitles } from '../../parts/returns.ts';
import type { Figure } from '../../parts/table.tsx';
import { groups } from './groups/list.ts';
import { movedSince } from './late.ts';

export type { Row };

export type Input = {
  holdings: readonly (Security & { account: string })[];
  market: PricesNowInput & Pick<ValuesInput, 'closes' | 'rates'>;
  history: History;
  reports?: Reports;
  portfolio?: { securities: Readonly<Record<string, { sector: string | null } | undefined>> };
  freshness?: undefined | { tradingDays: readonly string[]; sharesAsOf: Record<string, string> };
};

const heading = aggregate.bind(null, groups);

/** The funds that the returns are compared with. */
export const rivals = indexFunds.filter(({ symbol }) => ['SPY', 'QQQ', 'IWM'].includes(symbol));

/** Our return less that of each fund. What ours lacks or leaves out, the lead does too. */
function leads(ours: Figure, fund: (symbol: string) => number | null | undefined) {
  const own = amount(ours);
  const partial = typeof ours === 'number' ? undefined : ours.reason;
  return Object.fromEntries(
    rivals.map(({ symbol, name }): [string, Figure] => {
      const theirs = fund(symbol);
      if (own === null) return [symbol, ours];
      const lead = theirs == null ? null : own - theirs;
      return [symbol, figure(lead, `${name}: no price for a day of this span.`, partial)];
    }),
  );
}

function accountReturns({ history, market, freshness }: Input, accounts: ReadonlySet<string>, today: string) {
  const { month, year, twelveMonths } = spans(history, accounts, today);
  const titles = spanTitles(history, today);
  function result(span: 'month' | 'year' | 'twelve-months', title: string, period: PeriodResult | null) {
    const reason = period?.reason ?? incompleteHistory;
    const account = figure(period?.afterCosts, reason);
    const holdings = period?.holdingsAlone;
    const alone = typeof account !== 'number' && Number.isFinite(holdings) ? holdings : null;
    const value = alone ?? account;
    const funds = Object.fromEntries(
      rivals.map(({ symbol }) => {
        const own = symbol === 'SPY' ? market.indexHistory : null;
        const rows = own ?? market.histories?.[symbol] ?? [];
        return [symbol, period && betweenEvenings(rows, freshness?.tradingDays ?? [])(period)];
      }),
    );
    return {
      span,
      title,
      period,
      funds,
      label: alone === null ? `${title} (account return)` : `${title} (holdings alone)`,
      value,
      leads: leads(value, (symbol) => funds[symbol]?.change),
      account,
      alone,
      gain: figure(period?.gain, reason),
    };
  }
  return [
    result('month', titles.month, month),
    result('year', titles.year, year),
    result('twelve-months', 'Twelve months', twelveMonths),
  ];
}

export const modes = { account: 'By account', symbol: 'All accounts', kind: 'By kind', sector: 'By sector' };
const noSector = 'No sector';
const kindOf = (row: Row) => row.kind || 'Unknown';

/** How much of the value comes from a quote of today, and why the rest doesn't. Null while nothing is live. */
function liveShare(held: readonly Row[], at: string | null) {
  if (at === null || !held.length) return null;
  // A short position has a value below zero, and covers as much as a long one.
  const worth = (rows: readonly Row[]) => rows.reduce((sum, row) => sum + Math.abs(amount(row.value) ?? 0), 0);
  // One line for each symbol. Two accounts can have different reasons, as the broker's value is that of the account.
  const reasons = new Map<string, Set<string>>();
  for (const { name, notLive } of held) {
    if (notLive) reasons.set(name, (reasons.get(name) ?? new Set()).add(notLive));
  }
  return {
    share: ratio(worth(held.filter((row) => !row.notLive)), worth(held)),
    others: [...reasons].map(([name, all]) => ({ name, reason: [...all].join(' ') })),
  };
}

function movers(symbols: readonly Row[]) {
  const known = symbols.filter((row): row is Row & { dayChange: number } => typeof row.dayChange === 'number');
  const top = (direction: number) =>
    known
      .filter((row) => direction * row.dayChange > 0)
      .sort((a, b) => direction * (b.dayChange - a.dayChange))
      .slice(0, 3);
  return { rows: [...top(1), ...top(-1)], unknown: symbols.length - known.length };
}

export function calculate(
  { holdings, market, history, freshness, reports, portfolio }: Input,
  mode: keyof typeof modes = 'account',
  hide: readonly string[] = [],
) {
  const current = pricesNow(market);
  const { prices, ...status } = current;
  const { today, securityRows, byAccountRows } = valuation(market, current);
  function marketFunds(symbols: readonly Row[]) {
    return indexFunds.map(({ symbol, name, currency }) => {
      const held = symbols.find((row) => row.name === symbol);
      const row = held ?? securityRows([{ symbol, currency, quantity: 1 }], {})[0];
      if (!row) throw new Error('Missing fund valuation');
      return { ...row, description: name };
    });
  }

  // The prices and the evenings can both lag the actual market date.
  const chosen = byAccountRows(holdings, history, freshness);
  const known = chosen.filter((one) => one.sharesKnown);
  const kinds = [...new Set(known.flatMap(({ rows }) => rows.slice(0, -1).map(kindOf)))];
  const hidden = kinds.filter((kind) => hide.includes(kind));
  // The last row is the cash, which can't be hidden.
  const valued = known.map((one) => ({
    ...one,
    rows: one.rows.filter((row, index) => index === one.rows.length - 1 || !hidden.includes(kindOf(row))),
  }));
  const unknown = chosen.filter((one) => !one.sharesKnown).map((one) => one.account);
  const accounts = new Set(chosen.map((one) => one.account));
  const { recorded = history.accounts } = history;
  // The percent of the day starts from the evening of this day alone. Any other is before or after some of the change.
  const pricesDay = status.day ?? '';
  const dayBefore = freshness && tradingDays(freshness.tradingDays.filter((day) => day < pricesDay)).last;
  const missed = figure(null, `The evening of ${dayBefore} is missing, so the day has no percent.`);
  let someMissed = false;
  let previousTotal: number | null = 0;
  let sections = valued.map(({ account, rows, stale }) => {
    const evenings = Object.hasOwn(recorded, account) ? recorded[account] : undefined;
    const evening = evenings?.findLast(
      ({ day, holdings }) => holdings != null && !!day && (freshness ? day === dayBefore : day < pricesDay),
    );
    // An evening has one value for all holdings, so nothing can be left out of it.
    const previous =
      !hidden.length && evening?.cash != null && evening.holdings != null ? evening.cash + evening.holdings : null;
    previousTotal = previousTotal !== null && previous !== null ? previousTotal + previous : null;
    const title = heading(account, rows, previous);
    if (stale) title.note = stale;
    if (!evening && dayBefore && !hidden.length) {
      title.dayShare = missed;
      someMissed = true;
    }
    return { heading: title, rows };
  });
  const all = sections.flatMap(({ heading, rows }) =>
    rows.map((row, index) => ({ ...row, name: `${heading.name}: ${row.name}`, cash: index === rows.length - 1 })),
  );
  // The total says whom it leaves out, so no number of it passes for everything.
  const left = unknown.map((name) => missingRow(name, 'Shares unavailable.'));
  const subtotal = (cash: boolean) => sumFigure([...all.filter((row) => row.cash === cash), ...left]);
  const total = {
    ...heading('Total', [...all, ...left], previousTotal),
    holdings: subtotal(false),
    cash: subtotal(true),
  };
  if (someMissed) total.dayShare = missed;
  const held = sections.flatMap(({ rows }) => rows.slice(0, -1));
  const bySymbol = Map.groupBy(held, (row) => row.name);
  const symbols = Array.from(bySymbol, ([name, rows]) => {
    const [first] = rows;
    if (!first) throw new Error('Empty symbol group');
    if (rows.length === 1) return first;
    return {
      ...heading(name, rows, null, true),
      trading: first.trading,
      closeDay: first.closeDay,
      kind: rows.every((row) => row.kind === first.kind) ? first.kind : undefined,
      description: rows.find((row) => row.description)?.description,
      note: [...new Set(rows.map((row) => row.note).filter(Boolean))].join(', '),
    };
  });
  if (mode !== 'account') {
    const cash = { name: 'Cash', value: total.cash };
    total.note = sections.flatMap(({ heading: { name, note } }) => (note ? [`${name}: ${note}`] : [])).join(', ');
    if (mode === 'symbol') sections = [{ heading: { ...total, name: modes.symbol }, rows: [...symbols, cash] }];
    else {
      const groupOf = (row: Row) =>
        mode === 'kind' ? kindOf(row) : own(portfolio?.securities, row.name)?.sector || noSector;
      sections = Array.from(Map.groupBy(symbols, groupOf), ([name, rows]) => {
        const positions = rows.flatMap((row) => bySymbol.get(row.name) ?? [row]);
        return { heading: heading(name, positions, null), rows };
      });
      if (mode === 'sector') {
        // The largest first, then those without a known value, and what has no sector last.
        const rank = ({ name, value }: Row) => (name === noSector ? -Infinity : (amount(value) ?? -Number.MAX_VALUE));
        sections.sort((a, b) => rank(b.heading) - rank(a.heading));
      }
      sections.push({ heading: { ...cash, name: 'Cash balances' }, rows: [cash] });
    }
  }
  for (const row of [total, ...sections.flatMap(({ heading, rows }) => [heading, ...rows])]) {
    // Use the displayed dollar price, including when accounts have no common price.
    if (row.price !== undefined) row.company = reportOf(row, reports, market, today);
    row.weight = weight(row, total);
  }
  const funds = marketFunds(symbols);
  const change = total.dayShare ?? figure(null, 'Day change unavailable.');
  return {
    status,
    /** The accounts that nothing here counts, except the returns, which come from the evenings. */
    unknown,
    /** The kinds that are held, and those of them that no figure here counts. */
    kinds,
    hidden,
    funds,
    sections,
    total,
    live: liveShare(held, status.at),
    moved: movedSince(held, { market, history }, status.at),
    movers: movers(symbols),
    day: {
      label: 'Day',
      value: change,
      gain: total.dayChange,
      leads: leads(change, (symbol) => amount(funds.find(({ name }) => name === symbol)?.dayShare)),
    },
    returns: accountReturns({ holdings, history, market, freshness }, accounts, today),
  };
}
