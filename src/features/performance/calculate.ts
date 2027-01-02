import { oneDay } from '../../attribution/one-day.ts';
import { accountReturn, type Observation, rateOn, together } from '../../core/account-return.ts';
import { dayReturn, indexLine, type LinePoint } from '../../core/growth.ts';
import { type Period, periods } from '../../core/periods.ts';
import { calendarDays, MIN_DAYS, type RatioDay, ROLLING_FROM, ratios } from '../../core/ratios.ts';
import { byYear, overPeriod, since } from '../../core/results.ts';
import { figure } from '../../parts/figures.ts';
import { marketDate } from '../../parts/positions.ts';
import type { PerformanceProps } from './feature.ts';

export const spans = {
  month: 'This month',
  year: 'This year',
  twelveMonths: 'Twelve months',
  everything: 'Everything',
};

export const defaultSpan = 'year';
export const minimumRiskDays = 20;
export const mostAccounts = 4;
export const mostEvenings = 60;

type Members = PerformanceProps['portfolio']['members'];
type Input = Omit<PerformanceProps, 'query' | 'history' | 'portfolio'> & {
  portfolio: { members?: Members | null };
  history: Omit<PerformanceProps['history'], 'accounts'> & { accounts: Record<string, Observation[]> };
};

function isDay(day: string) {
  const time = Date.parse(day);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}

function combined({ history, holdings }: Input, today: string) {
  const accounts = new Set([...Object.keys(history.accounts), ...holdings.map((one) => one.account)]);
  const grouped = new Map<string, Observation[]>();
  for (const account of accounts) {
    const evenings = Object.hasOwn(history.accounts, account) ? history.accounts[account] : undefined;
    if (!Array.isArray(evenings) || !evenings.length) return [];
    const seen = new Set<string>();
    for (const one of evenings) {
      const { day, holdings, shares, cash } = one;
      if (
        seen.has(day) ||
        day > today ||
        !isDay(day) ||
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

type Days = ReturnType<typeof accountReturn>['days'];

/** From 100 on the first evening. An evening with an unknown return is a gap, and the next one goes on from before it. */
function growthLine(observations: readonly Observation[], days: Days): LinePoint[] {
  let value = 100;
  return observations.map(({ day }, i) => {
    const change = i ? days[i - 1]?.return : 0;
    if (change == null) return { day, value: null };
    value *= 1 + change;
    return { day, value };
  });
}

function accountValue({ holdings, cash }: Observation) {
  return cash === null ? null : holdings + cash;
}

/** From the value of the first evening. After one that doesn't add up, nobody knows how much was paid in. */
function paidInLine(observations: readonly Observation[], days: Days): LinePoint[] {
  const [first] = observations;
  if (!first) return [];
  let value = accountValue(first);
  const line = new Map([[first.day, value]]);
  for (const { to, addsUp, outsideFlows } of days) {
    if (!addsUp) value = null;
    for (const { day, amount } of value === null ? [] : outsideFlows) {
      // Money can move on a day without an evening.
      value = (value ?? 0) + amount;
      line.set(day, value);
    }
    line.set(to, value);
  }
  return [...line].map(([day, value]) => ({ day, value }));
}

/** Which names made the difference to the index on the last closed day, or why nobody knows. */
function why(
  { portfolio: { members }, market, holdings, history }: Input,
  input: Parameters<typeof since>[0],
  tradingDays: readonly string[],
) {
  const last = input.observations.at(-1)?.day;
  const [from, day] = tradingDays.filter((one) => last && one <= last).slice(-2);
  if (!from || !day) return { missing: 'There is no evening after a day of trading yet.' };
  if (!members?.rows.length) return { missing: "There is no list of the index's members yet." };
  if (members.day !== day) {
    return { missing: `The newest list of the index's members is of ${members.day}. The last closed day is ${day}.` };
  }
  const result = overPeriod({ ...input, from, to: day });
  if (result?.start == null || result.afterCosts === null) {
    return { missing: `The return of ${day} is unknown. ${result?.reason ?? 'An evening is missing.'}` };
  }
  const index = market.indexHistory ?? market.histories?.SPY ?? [];
  const at = index.findIndex((one) => one.day === day);
  const indexReturn = index[at - 1]?.day === from ? dayReturn(index, at, false) : null;
  if (indexReturn === null) return { missing: `The price of the index is missing for ${from} or ${day}.` };

  const currencies = new Map<string, string>();
  for (const one of [...history.transactions, ...holdings]) {
    if ('quantity' in one) currencies.set(one.symbol, one.currency);
  }
  const shares = input.observations.find((one) => one.day === from)?.shares ?? {};
  const held = Object.entries(shares).map(([symbol, quantity]) => {
    const rows = market.histories?.[symbol] ?? [];
    const row = rows.findIndex((one) => one.day === day);
    const close = rows[row - 1]?.close;
    const change = dayReturn(rows, row, false);
    const [before, after] = [from, day].map((one) => rateOn(history.ratesByDay, currencies.get(symbol) ?? '', one));
    if (close === undefined || change === null || !before || !after) return { symbol, value: 0, return: null };
    return { symbol, value: quantity * close * before, return: ((1 + change) * after) / before - 1 };
  });
  // Like the return, the weights count the day's money from outside as there from the start.
  const total = result.start + result.outsideMoney;
  const { difference, names, ...rest } = oneDay({
    total,
    holdings: held,
    members: members.rows,
    accountReturn: result.afterCosts,
    indexReturn,
  });
  const others = names.reduce((sum, one) => sum - one.difference, difference);
  return { day, difference, names, others, addsUp: rest.addsUp, withoutReturn: rest.withoutReturn.length };
}

type Result = Pick<ReturnType<typeof calculate>, 'result' | 'risk' | 'reason'>;

/** The return of the money and the figures of the risk, or why there is none. */
export function moneyAndRisk({ result, risk, reason }: Result) {
  const unavailable = result ? result.reason : (reason ?? 'Need at least two complete evenings.');
  const riskReason = unavailable ?? (!risk ? `Need a span of at least ${minimumRiskDays} days.` : null);
  const noRate = unavailable ?? 'No money-weighted rate could be determined.';
  return {
    unavailable,
    moneyWeighted: figure(result?.moneyWeighted, noRate),
    risks: (
      [
        ['volatility', 'Volatility', 'percent', 'How widely returns vary, per year.', 'Need 30 days and two returns.'],
        ['worstFall', 'Worst fall', 'percent', 'Largest drop from a previous high.', ''],
        ['sharpe', 'Sharpe', 'ratio', 'Return relative to volatility.', 'Need 30 days and variation in daily returns.'],
        ['sortino', 'Sortino', 'ratio', 'Return relative to downside risk.', 'Need 30 days and a loss.'],
        ['worstTail', 'Worst tail', 'percent', 'Average loss on the worst 5% of days.', ''],
        [
          'sharpeProbability',
          'Sharpe probability',
          'percent',
          'Estimated chance the true Sharpe ratio is positive.',
          'Need 30 daily returns with variation.',
        ],
      ] as const
    ).map(([key, title, format, meaning, missing]) => {
      return { title, format, meaning, figure: figure(risk?.[key], riskReason ?? missing) };
    }),
  };
}

type Year = ReturnType<typeof calculate>['years'][number];

export function yearFigure(row: Year, key: 'start' | 'outsideMoney' | 'gain' | 'end' | 'afterCosts' | 'holdingsAlone') {
  const value = key === 'outsideMoney' && row.reason ? null : row[key];
  return figure(value, row.reason ?? 'Account value unavailable.');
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
  const calendarEnd = tradingDays.every(isDay) ? tradingDays.at(-1) : undefined;
  function benchmark({ from, to }: Period, days = [from, to]) {
    // Use the preceding close on a non-trading evening, but not past the calendar's coverage.
    const opening = tradingDays.findLast((day) => day <= from);
    if (!opening || !calendarEnd || calendarEnd < to) return null;
    const missing = new Set(tradingDays.filter((day) => day >= opening && day <= to));
    const rows = index.filter(({ day }) => day >= opening && day <= to);
    for (const { day, close } of rows) {
      if (!missing.delete(day) || !Number.isFinite(close) || close <= 0) return null;
    }
    if (missing.size) return null;
    let line: LinePoint[];
    try {
      line = indexLine({ index: rows, days }).line;
    } catch {
      // A broken price adjustment rules out SPY, but the account is still measurable.
      return null;
    }
    const first = line[0]?.value;
    const last = line.at(-1)?.value;
    if (first == null || last == null || !Number.isFinite(last)) return null;
    return {
      line,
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
  const within = ({ day }: { day: string }) => result && day >= result.from && day <= result.to;
  const selected = observations.filter(within);
  const comparison =
    result &&
    benchmark(
      result,
      selected.map((one) => one.day),
    );
  const evenings = result ? accountReturn({ ...input, observations: selected }).days : [];
  function growth() {
    if (!result) return [];
    const accounts = Object.entries(history.accounts);
    const [only] = accounts.length === 1 ? accounts : [];
    const lines = [
      { name: only?.[0] ?? 'All chosen accounts', points: growthLine(selected, evenings) },
      { name: 'SPY, with dividends', points: comparison?.line ?? [] },
    ];
    if (only || accounts.length > mostAccounts) return lines;
    for (const [name, rows] of accounts) {
      const own = rows.filter(within).sort((a, b) => a.day.localeCompare(b.day));
      const transactions = history.transactions.filter((one) => one.account === name);
      const { days } = accountReturn({ ...input, observations: own, transactions });
      lines.push({ name, points: growthLine(own, days) });
    }
    return lines;
  }
  function risk() {
    if (!result || result.afterCosts === null) return null;
    const series: RatioDay[] = [];
    for (const one of evenings) {
      if (one.return === null) return null;
      series.push({ day: one.to, return: one.return, index: one.to === result.to ? (comparison?.last ?? null) : null });
    }
    const figures = ratios({ start: { day: result.from, index: comparison?.first ?? null }, days: series });
    const minimumEnd = new Date(result.from);
    minimumEnd.setUTCDate(minimumEnd.getUTCDate() + minimumRiskDays);
    return { figures, short: Date.parse(result.to) < minimumEnd.getTime() };
  }
  const measured = risk();
  const rolling = measured?.figures.rolling ?? [];
  // Each further evening is one more return and at least one more day.
  const moreDays =
    measured && result
      ? Math.max(0, ROLLING_FROM - evenings.length, MIN_DAYS - calendarDays(result.from, result.to))
      : null;
  return {
    result,
    years,
    index: comparison?.change ?? null,
    growth: growth(),
    money: [
      { name: 'Value', points: selected.map((one) => ({ day: one.day, value: accountValue(one) })) },
      { name: 'Money paid in', points: paidInLine(selected, evenings) },
    ],
    evenings: selected
      .map((one, i) => ({ day: one.day, value: accountValue(one), change: evenings[i - 1] }))
      .reverse()
      .slice(0, mostEvenings),
    eveningCount: selected.length,
    rolling: {
      volatility: rolling.map(({ day, volatility }) => ({ day, value: volatility })),
      sharpe: rolling.map(({ day, sharpe }) => ({ day, value: sharpe })),
      moreDays,
    },
    difference: measured?.figures.overIndex ?? null,
    risk: measured && !measured.short ? measured.figures : null,
    reason,
    why: why(data, input, tradingDays),
  };
}
