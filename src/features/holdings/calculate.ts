import { type PricesNowInput, pricesNow } from '../../core/prices-now.ts';
import { type Holding, rateOf, type ValuesInput, values } from '../../core/values.ts';
import type { Figure, Table } from '../../parts/table.tsx';
import { groups } from './groups/list.ts';

export type Column = Parameters<typeof Table<Row>>[0]['columns'][1] & {
  aggregate?: (rows: readonly Row[], previous: number | null) => Partial<Row>;
};

type Input = {
  holdings: readonly (Holding & { account: string; kind?: string; name?: string })[];
  market: PricesNowInput & Pick<ValuesInput, 'closes' | 'rates'>;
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

export const zeroCost = 'Cost is zero.';

export function figure(value: number | null | undefined, unavailable: string, partial?: string): Figure {
  if (value == null || !Number.isFinite(value)) {
    return { value: null, reason: partial ? `${unavailable} ${partial}` : unavailable };
  }
  return partial ? { value, reason: partial } : value;
}

export function sum(rows: readonly Row[], metric: 'value' | 'gain' | 'cost' | 'dayChange' | 'shares') {
  let amount: number | null = null;
  const missing: string[] = [];
  for (const row of rows) {
    const value = row[metric];
    if (typeof value === 'number') amount = (amount ?? 0) + value;
    else if (value !== undefined) missing.push(row.name);
  }
  return { amount, partial: missing.length ? `Omitted: ${missing.join(', ')}.` : undefined };
}

export function sumFigure(rows: readonly Row[], metric: Parameters<typeof sum>[1], unavailable: string) {
  const { amount, partial } = sum(rows, metric);
  return figure(amount, unavailable, partial);
}

export function ratio(amount: Figure | null | undefined, basis: Figure | null) {
  return typeof amount === 'number' && typeof basis === 'number' && Number.isFinite(basis) && basis !== 0
    ? amount / basis
    : null;
}

function heading(name: string, rows: readonly Row[], previous: number | null): Row {
  const result: Row = { name, value: sumFigure(rows, 'value', 'No usable value sum.') };
  for (const column of new Set(groups.flatMap((group) => group.columns))) {
    Object.assign(result, column.aggregate?.(rows, previous));
  }
  return result;
}

function combine(rows: Row[]): Row {
  const [first] = rows;
  if (!first) throw new Error('Empty symbol group');
  if (rows.length === 1) return first;
  const result = heading(first.name, rows, null);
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
    note: [...new Set(rows.map((row) => row.note).filter(Boolean))].join(', '),
  };
}

const unknownKind = 'Unknown';
export const modes = { account: 'By account', symbol: 'All accounts', kind: 'By kind' };

export function calculate({ holdings, market, history }: Input, mode: keyof typeof modes = 'account') {
  const { prices, ...status } = pricesNow(market);
  const { closes, rates } = market;
  if (holdings.length === 0) return { status, sections: [], total: null };

  const byAccount = Map.groupBy(holdings, (one) => one.account);
  const accounts = new Set([...Object.keys(history.accounts), ...byAccount.keys()]);
  let previousTotal: number | null = 0;
  const accountSections = [...accounts].map((account) => {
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
        description: holding.name ?? '',
        kind: holding.kind || unknownKind,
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
    const cash = { name: 'Cash', value: figure(evenings?.at(-1)?.cash, 'Cash unavailable for the last evening.') };
    const evening = evenings?.findLast(({ day }) => !!day && !!status.day && day < status.day);
    const previous = evening?.cash != null && evening.holdings != null ? evening.cash + evening.holdings : null;
    previousTotal = previousTotal !== null && previous !== null ? previousTotal + previous : null;
    rows.push(cash);
    return { heading: heading(account, rows, previous), rows };
  });
  const all = accountSections.flatMap(({ heading: { name }, rows }) =>
    rows.map((row) => ({ ...row, name: `${name}: ${row.name}` })),
  );
  const total = heading('Total', all, previousTotal);
  let sections = accountSections;
  if (mode !== 'account') {
    const balances = all.filter((row) => !row.kind);
    const cash = { name: 'Cash', value: sumFigure(balances, 'value', 'Cash unavailable.') };
    const positions = accountSections.flatMap(({ rows }) => rows.filter((row) => row.kind));
    const symbols = Map.groupBy(positions, (row) => row.name).values();
    const buckets = Map.groupBy(symbols, ([first, ...rest]) => {
      if (mode === 'symbol') return modes.symbol;
      return first?.kind && rest.every(({ kind }) => kind === first.kind) ? first.kind : unknownKind;
    });
    sections = Array.from(buckets, ([name, bucket]) => {
      const rows = bucket.map(combine);
      if (mode === 'symbol') rows.push(cash);
      return { heading: mode === 'symbol' ? { ...total, name } : heading(name, bucket.flat(), null), rows };
    });
    if (mode === 'kind') sections.push({ heading: { ...cash, name: 'Cash balances' }, rows: [cash] });
  }
  for (const row of [total, ...sections.flatMap(({ heading, rows }) => [heading, ...rows])]) {
    row.weight = figure(ratio(row.value, total.value), 'Value or total unavailable, or total is zero.');
  }
  return { status, sections, total };
}
