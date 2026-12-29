import { type PricesNowInput, pricesNow } from '../../core/prices-now.ts';
import { type Holding, rateOf, type ValuesInput, values } from '../../core/values.ts';
import type { Figure, Table } from '../../parts/table.tsx';
import { groups } from './groups/list.ts';
import { figure, ratio, sumFigure, zeroCost } from './groups/position.ts';

export type Column = Parameters<typeof Table<Row>>[0]['columns'][1] & {
  aggregate?: (rows: Row[], previous: number | null) => Partial<Row>;
};

type Input = {
  holdings: readonly (Holding & { account: string; kind?: string; name?: string })[];
  market: PricesNowInput & Pick<ValuesInput, 'closes' | 'rates'> & { symbols?: Record<string, { name: string }> };
  history: { accounts: Record<string, readonly { day?: string; holdings?: number; cash: number | null }[]> };
};

export type Row = {
  name: string;
  value: Figure;
  note?: string;
  description?: string;
  kind?: string;
  price?: Figure;
  weight?: Figure;
  dayChange?: Figure;
  dayShare?: Figure;
  overnight?: Figure;
  sinceOpen?: Figure;
  gain?: Figure;
  share?: Figure;
  shares?: Figure;
  cost?: Figure;
};

function heading(name: string, rows: Row[], previous: number | null): Row {
  const result = { name, value: sumFigure(rows, 'value', 'No usable value sum.') };
  const columns = new Set<Column>(groups.flatMap((group) => group.columns));
  for (const column of columns) Object.assign(result, column.aggregate?.(rows, previous));
  return result;
}

function combine(name: string, rows: Row[]): Row {
  const [first] = rows;
  if (!first) throw new Error('Empty symbol group');
  if (rows.length === 1) return first;
  const result = heading(name, rows, null);
  for (const field of ['price', 'dayShare', 'overnight', 'sinceOpen'] as const) {
    const value = first[field];
    result[field] =
      value !== undefined && rows.every((row) => row[field] === value)
        ? value
        : figure(null, 'No common figure across accounts.');
  }
  return {
    ...first,
    ...result,
    description: rows.find((row) => row.description)?.description ?? '',
    shares: sumFigure(rows, 'shares', 'Shares unavailable.'),
    note: [...new Set(rows.map((row) => row.note).filter(Boolean))].join(', '),
  };
}

export const modes = { account: 'By account', symbol: 'All accounts', kind: 'By kind' };

export function calculate({ holdings, market, history }: Input, mode: keyof typeof modes = 'account') {
  const { prices, ...status } = pricesNow(market);
  const { closes, rates } = market;
  if (holdings.length === 0) return { status, sections: [], total: null };

  const byAccount = Map.groupBy(holdings, (one) => one.account);
  const accounts = new Set([...Object.keys(history.accounts), ...byAccount.keys()]);
  let previousTotal: number | null = 0;
  const accountsHeld = [...accounts].map((account) => {
    const held = byAccount.get(account) ?? [];
    const rows: Row[] = values({ holdings: held, closes, rates, quotes: prices }).holdings.map((one, index) => {
      const holding = held[index];
      if (!holding) throw new Error('Missing holding for valuation');
      const rate = rateOf(holding.currency, rates);
      const broker = one.priceFrom === 'broker';
      const price = !broker && status.day && one.priceDay === status.day ? prices[one.symbol] : undefined;
      const notes = [];
      if (broker) notes.push('Broker price');
      if (status.day && one.priceFrom && one.priceDay !== status.day) notes.push(one.priceDay ?? 'Unknown price date');
      if (one.priceFrom === 'quote' && market.quotes?.[one.symbol]?.suspect) notes.push('Suspect quote');
      const priceReason = Number.isFinite(one.price) ? 'Exchange rate unavailable.' : 'Price unavailable.';
      const gainReason = Number.isFinite(one.value) ? 'Cost unavailable.' : priceReason;
      return {
        name: one.symbol,
        description: holding.name ?? market.symbols?.[one.symbol]?.name ?? '',
        kind: holding.kind || 'Unknown',
        price: figure(one.price !== null && rate !== null ? one.price * rate : null, priceReason),
        note: notes.join(', '),
        dayChange: figure(price ? one.dayChange : null, 'Day change unavailable.'),
        dayShare: figure(price ? one.dayShare : null, 'Day change unavailable.'),
        overnight: figure(price?.overnight, 'Change before opening unavailable.'),
        sinceOpen: figure(price?.sinceOpen, 'Change since opening unavailable.'),
        value: figure(one.value, priceReason),
        gain: figure(one.gain, gainReason),
        share: figure(one.gainShare, one.cost === 0 ? zeroCost : gainReason),
        shares: figure(one.quantity, 'Shares unavailable.'),
        cost: figure(one.cost, 'Cost unavailable in dollars.'),
      };
    });
    const evenings = Object.hasOwn(history.accounts, account) ? history.accounts[account] : undefined;
    rows.push({ name: 'Cash', value: figure(evenings?.at(-1)?.cash, 'Cash unavailable for the last evening.') });
    const evening = evenings?.findLast(({ day }) => !!day && !!status.day && day < status.day);
    const previous = evening?.cash != null && evening.holdings != null ? evening.cash + evening.holdings : null;
    previousTotal = previousTotal !== null && previous !== null ? previousTotal + previous : null;
    return { heading: heading(account, rows, previous), rows };
  });
  const total = heading(
    'Total',
    accountsHeld.flatMap(({ heading, rows }) => rows.map((row) => ({ ...row, name: `${heading.name}: ${row.name}` }))),
    previousTotal,
  );
  const sections = mode === 'account' ? accountsHeld : [];
  if (mode !== 'account') {
    const all = accountsHeld.flatMap((section) => section.rows);
    const balances = all.filter((row) => !row.kind);
    const cash = { name: 'Cash', value: sumFigure(balances, 'value', 'Cash unavailable.') };
    const positions = all.filter((row): row is Row & { kind: string } => !!row.kind);
    const buckets = Map.groupBy(positions, (row) => (mode === 'kind' ? row.kind : modes.symbol));
    for (const [name, held] of buckets) {
      const rows = Array.from(
        Map.groupBy(held, (row) => row.name),
        ([symbol, entries]) => combine(symbol, entries),
      );
      if (mode === 'symbol') rows.push(cash);
      sections.push({ heading: mode === 'symbol' ? { ...total, name } : heading(name, held, null), rows });
    }
    if (mode === 'kind') sections.push({ heading: { ...cash, name: 'Cash balances' }, rows: [cash] });
  }
  for (const row of [total, ...sections.flatMap(({ heading, rows }) => [heading, ...rows])]) {
    row.weight = ratio(row.value, total.value, 'Total value unavailable.');
  }
  return { status, sections, total };
}
