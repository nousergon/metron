import { accountReturn, type Observation, together } from '../../core/account-return.ts';
import { dayReturn, indexLine, type LinePoint } from '../../core/growth.ts';
import { type Period, periods } from '../../core/periods.ts';
import { type RatioDay, ratios } from '../../core/ratios.ts';
import { byYear, overPeriod, since } from '../../core/results.ts';
import type { PerformanceProps } from './feature.ts';

export const spans = {
  month: 'This month',
  year: 'This year',
  twelveMonths: 'Twelve months',
  everything: 'Everything',
};

export const defaultSpan = 'year';
export const minimumReturns = 20;

const marketDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', dateStyle: 'short' });

type Input = Omit<PerformanceProps, 'query' | 'history'> & {
  history: Omit<PerformanceProps['history'], 'accounts'> & { accounts: Record<string, Observation[]> };
};

function combined({ history, holdings }: Input, today: string) {
  const accounts = new Set([...Object.keys(history.accounts), ...holdings.map((one) => one.account)]);
  const grouped = new Map<string, Observation[]>();
  for (const account of accounts) {
    const seen = new Set<string>();
    for (const one of history.accounts[account] ?? []) {
      const { day, holdings, shares, cash } = one;
      if (
        seen.has(day) ||
        day > today ||
        !Number.isFinite(Date.parse(day)) ||
        new Date(day).toISOString().slice(0, 10) !== day ||
        !Number.isFinite(holdings) ||
        !shares ||
        !Object.values(shares).every(Number.isFinite) ||
        (cash !== null && !Number.isFinite(cash))
      ) {
        return [];
      }
      seen.add(day);
      const group = grouped.get(day) ?? [];
      group.push(one);
      grouped.set(day, group);
    }
  }
  const groups = [...grouped.values()];
  if (!groups.every((group) => group.length === accounts.size)) return [];
  return groups.map((group) => together(group)).sort((a, b) => a.day.localeCompare(b.day));
}

export function calculate(data: Input, span: keyof typeof spans = defaultSpan) {
  const { market, history, freshness } = data;
  const today = marketDate.format(new Date(market.now));
  const observations = Array.isArray(history.transactions) ? combined(data, today) : [];
  const days = observations.map((one) => one.day);
  const input = { observations, transactions: history.transactions, ratesByDay: history.ratesByDay };
  const period = span === 'everything' ? null : periods({ days, today })[span];
  const result = span === 'everything' ? since(input).since : period && overPeriod({ ...input, ...period });
  // The interval ending on the first usable evening explains the cut made by since.
  const cut = span === 'everything' ? (result?.from ?? days.at(-1)) : undefined;
  const previous = cut && days.findLast((day) => day < cut);
  const reason = previous && cut ? overPeriod({ ...input, from: previous, to: cut })?.reason : null;

  const index = market.indexHistory ?? market.histories?.SPY ?? [];
  const tradingDays = freshness.tradingDays.toSorted();
  const closes = Map.groupBy(index, (row) => row.day);
  function benchmark({ from, to }: Period) {
    // On a non-trading evening the opening level needs the preceding close.
    const opening = tradingDays.findLast((day) => day <= from);
    if (!opening) return null;
    for (const day of tradingDays) {
      if (day < opening || day > to) continue;
      const rows = closes.get(day);
      const row = rows?.[0];
      if (!row || rows?.length !== 1 || !Number.isFinite(row.close) || row.close <= 0) return null;
    }
    let line: LinePoint[];
    try {
      line = indexLine({ index, days: [from, to] }).line;
    } catch {
      // A broken price adjustment rules out SPY, but the account is still measurable.
      return null;
    }
    const first = line[0]?.value;
    const last = line[1]?.value;
    if (first == null || last == null || !Number.isFinite(last)) return null;
    return {
      first,
      last,
      change: dayReturn(
        [
          { day: from, close: first },
          { day: to, close: last },
        ],
        1,
        false,
      ),
    };
  }

  const years = byYear(input).years.map((year) => ({ ...year, index: benchmark(year)?.change ?? null }));
  const comparison = result && benchmark(result);
  function risk() {
    if (!result || result.afterCosts === null) return null;
    const series: RatioDay[] = [];
    const selected = observations.filter(({ day }) => day >= result.from && day <= result.to);
    for (const one of accountReturn({ ...input, observations: selected }).days) {
      if (one.return === null) return null;
      series.push({ day: one.to, return: one.return, index: one.to === result.to ? (comparison?.last ?? null) : null });
    }
    const figures = ratios({ start: { day: result.from, index: comparison?.first ?? null }, days: series });
    return { figures, short: series.length < minimumReturns };
  }
  const measured = risk();
  return {
    result,
    years,
    index: comparison?.change ?? null,
    difference: measured?.figures.overIndex ?? null,
    risk: measured && !measured.short ? measured.figures : null,
    reason,
  };
}
