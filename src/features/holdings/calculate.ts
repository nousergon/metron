import { company, type Facts } from '../../core/company.ts';
import { type PricesNowInput, pricesNow } from '../../core/prices-now.ts';
import type { PeriodResult } from '../../core/results.ts';
import { own, type ValuesInput } from '../../core/values.ts';
import { indexFunds } from '../../data/sample.ts';
import { figure, type Row, sumFigure } from '../../parts/figures.ts';
import { heading as aggregate, type Security, valuation, weight } from '../../parts/positions.ts';
import { type History, incompleteHistory, spans, spanTitles } from '../../parts/returns.ts';
import { groups } from './groups/list.ts';

export type { Row };

type Input = {
  holdings: readonly (Security & { account: string })[];
  market: PricesNowInput & Pick<ValuesInput, 'closes' | 'rates' | 'currencies'>;
  history: History;
  reports?: Readonly<Record<string, Facts | null>>;
  freshness?: { tradingDays: readonly string[]; sharesAsOf: Record<string, string> };
};

const heading = aggregate.bind(null, groups);

function accountReturns(history: History, accounts: ReadonlySet<string>, today: string) {
  const { month, year, twelveMonths } = spans(history, accounts, today);
  const titles = spanTitles(history, today);
  function result(label: string, span: PeriodResult | null) {
    const account = span?.afterCosts;
    const holdings = span?.holdingsAlone;
    const alone = !Number.isFinite(account) && Number.isFinite(holdings);
    return {
      label: alone ? `${label} (holdings alone)` : `${label} (account return)`,
      value: figure(alone ? holdings : account, span?.reason ?? incompleteHistory),
    };
  }
  return [result(titles.month, month), result(titles.year, year), result('Twelve months', twelveMonths)];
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

/** The rows of one symbol in several accounts as one. */
function oneRow(name: string, rows: readonly Row[]): Row {
  const [first] = rows;
  if (!first) throw new Error('Empty symbol group');
  if (rows.length === 1) return first;
  // An account that holds it in another currency than its prices has none of these.
  const { trading, closeDay } = rows.find((row) => row.closeDay) ?? first;
  return {
    ...heading(name, rows, null, true),
    trading,
    closeDay,
    kind: rows.every((row) => row.kind === first.kind) ? first.kind : undefined,
    description: rows.find((row) => row.description)?.description,
    note: [...new Set(rows.map((row) => row.note).filter(Boolean))].join(', '),
  };
}

export function calculate(
  { holdings, market, history, freshness, reports }: Input,
  mode: keyof typeof modes = 'account',
) {
  const current = pricesNow(market);
  const { prices, ...status } = current;
  const { today, securityRows, byAccountRows } = valuation(market, current);
  // A fund's row shows its price as it is held in the fund's own currency, or as the market has it.
  const funds = indexFunds.map(({ symbol, name, currency }) => {
    const held = securityRows(holdings.filter((one) => one.symbol === symbol && one.currency === currency));
    const row = held.length ? oneRow(symbol, held) : securityRows([{ symbol, currency, quantity: 1 }], {})[0];
    if (!row) throw new Error('Missing fund valuation');
    return { ...row, description: name };
  });

  if (holdings.length === 0) {
    return { status, funds, sections: [], total: null, returns: [], movers: null };
  }

  // The prices and the evenings can both lag the actual market date.
  const valued = byAccountRows(holdings, history, freshness);
  const accounts = new Set(valued.map((one) => one.account));
  const { recorded = history.accounts } = history;
  let previousTotal: number | null = 0;
  let sections = valued.map(({ account, rows, stale }) => {
    const evenings = Object.hasOwn(recorded, account) ? recorded[account] : undefined;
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
  const symbols = Array.from(bySymbol, ([name, rows]) => oneRow(name, rows));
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
      const facts = own(reports, row.name);
      // Without a day of its last close the row has no prices, and then no splits either: they are another listing's.
      const splits = (row.closeDay ? own(market.histories, row.name) : undefined)?.flatMap(({ day, split }) =>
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
    funds,
    sections,
    total,
    movers: movers(symbols),
    returns: accountReturns(history, accounts, today),
  };
}
