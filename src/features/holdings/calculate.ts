import { type Observation, together } from '../../core/account-return.ts';
import { company, type Facts } from '../../core/company.ts';
import { type Period, periods } from '../../core/periods.ts';
import { type PricesNowInput, pricesNow } from '../../core/prices-now.ts';
import { overPeriod, type ResultsInput } from '../../core/results.ts';
import type { ValuesInput } from '../../core/values.ts';
import { indexFunds } from '../../data/sample.ts';
import { figure, type Row, sumFigure } from '../../parts/figures.ts';
import { heading as aggregate, isDay, type Security, valuation, weight } from '../../parts/positions.ts';
import { groups } from './groups/list.ts';

export type { Row };

type Input = {
  holdings: readonly (Security & { account: string })[];
  market: PricesNowInput & Pick<ValuesInput, 'closes' | 'rates'>;
  history: Partial<Omit<ResultsInput, 'observations'>> & {
    accounts: Record<string, readonly (Partial<Observation> & Pick<Observation, 'cash'>)[]>;
  };
  reports?: Readonly<Record<string, Facts | null>>;
  freshness?: { tradingDays: readonly string[]; sharesAsOf: Record<string, string> };
};

const heading = aggregate.bind(null, groups);

function combined(history: Input['history'], accounts: ReadonlySet<string>, today: string) {
  const grouped = new Map<string, Observation[]>();
  for (const account of accounts) {
    const seen = new Set<string>();
    const evenings = Object.hasOwn(history.accounts, account) ? history.accounts[account] : undefined;
    if (!evenings?.length) return [];
    for (const one of evenings) {
      const { day, holdings, shares, cash } = one;
      if (
        !isDay(day) ||
        day > today ||
        seen.has(day) ||
        holdings === undefined ||
        !Number.isFinite(holdings) ||
        !shares ||
        !Object.values(shares).every(Number.isFinite) ||
        (cash !== null && !Number.isFinite(cash))
      ) {
        return [];
      }
      seen.add(day);
      const group = grouped.get(day) ?? [];
      group.push({ ...one, day, holdings, shares });
      grouped.set(day, group);
    }
  }
  const groups = [...grouped.values()];
  return groups.every((group) => group.length === accounts.size) ? groups.map((group) => together(group)) : [];
}

function accountReturns(history: Input['history'], accounts: ReadonlySet<string>, today: string) {
  const { transactions, ratesByDay } = history;
  const observations = combined(history, accounts, today);
  const days = observations.map(({ day }) => day);
  const { month, year, twelveMonths } = periods({ days, today });

  function result(label: string, period: Period | null) {
    const span =
      period && transactions
        ? overPeriod({ ...period, observations, transactions, ...(ratesByDay && { ratesByDay }) })
        : null;
    const account = span?.afterCosts;
    const holdings = span?.holdingsAlone;
    const alone = !Number.isFinite(account) && Number.isFinite(holdings);
    return {
      label: alone ? `${label} (holdings alone)` : `${label} (account return)`,
      value: figure(alone ? holdings : account, span?.reason ?? 'Incomplete account history.'),
    };
  }
  return [result('This month', month), result('This year', year), result('Twelve months', twelveMonths)];
}

export const modes = { account: 'By account', symbol: 'All accounts', kind: 'By kind' };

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
  { holdings, market, history, freshness, reports }: Input,
  mode: keyof typeof modes = 'account',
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

  if (holdings.length === 0) {
    return { status, funds: marketFunds([]), sections: [], total: null, returns: [], movers: null };
  }

  // The prices and the evenings can both lag the actual market date.
  const valued = byAccountRows(holdings, history, freshness);
  const accounts = new Set(valued.map((one) => one.account));
  let previousTotal: number | null = 0;
  let sections = valued.map(({ account, rows, stale }) => {
    const evenings = Object.hasOwn(history.accounts, account) ? history.accounts[account] : undefined;
    const evening = evenings?.findLast(({ day }) => !!day && !!status.day && day < status.day);
    const previous = evening?.cash != null && evening.holdings != null ? evening.cash + evening.holdings : null;
    previousTotal = previousTotal !== null && previous !== null ? previousTotal + previous : null;
    const title = heading(account, rows, previous);
    if (stale) title.note = stale;
    return { heading: title, rows };
  });
  const all = sections.flatMap(({ heading, rows }) =>
    rows.map((row, index) => ({ ...row, name: `${heading.name}: ${row.name}`, cash: index === rows.length - 1 })),
  );
  const subtotal = (cash: boolean) => sumFigure(all.filter((row) => row.cash === cash));
  const total = { ...heading('Total', all, previousTotal), holdings: subtotal(false), cash: subtotal(true) };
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
      const kinds = Map.groupBy(symbols, (row) => row.kind || 'Unknown');
      sections = Array.from(kinds, ([kind, rows]) => {
        const positions = rows.flatMap((row) => bySymbol.get(row.name) ?? [row]);
        return { heading: heading(kind, positions, null), rows };
      });
      sections.push({ heading: { ...cash, name: 'Cash balances' }, rows: [cash] });
    }
  }
  for (const row of [total, ...sections.flatMap(({ heading, rows }) => [heading, ...rows])]) {
    // Use the displayed dollar price, including when accounts have no common price.
    if (row.price !== undefined) {
      const facts = reports && Object.hasOwn(reports, row.name) ? reports[row.name] : undefined;
      const splits = market.histories?.[row.name]?.flatMap(({ day, split }) =>
        split != null && split !== 1 && day <= today ? [{ day, ratio: split }] : [],
      );
      row.company = company({
        facts: facts ?? (row.kind === 'fund' ? null : []),
        price: typeof row.price === 'number' ? row.price : null,
        splits: splits ?? [],
        today,
      });
    }
    row.weight = weight(row, total);
  }
  return {
    status,
    funds: marketFunds(symbols),
    sections,
    total,
    movers: movers(symbols),
    returns: accountReturns(history, accounts, today),
  };
}
