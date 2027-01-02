import type { company } from '../core/company.ts';
import type { trading } from '../core/trading.ts';
import type { Figure, FigureColumn } from './table.tsx';

export type Row = {
  name: string;
  value: Figure;
  note?: string;
  /** Why its value has no quote of today, or null if it has one. */
  notLive?: string | null;
  description?: string | undefined;
  kind?: string | undefined;
  company?: ReturnType<typeof company>;
  trading?: ReturnType<typeof trading> | undefined;
  closeDay?: string | undefined;
  price?: Figure;
  localPrice?: number | null;
  weight?: Figure;
  dayChange?: Figure;
  dayShare?: Figure;
  overnight?: Figure;
  sinceOpen?: Figure;
  /** The day's change in its two parts, in dollars. A row has both or none. */
  overnightDollars?: Figure;
  sinceOpenDollars?: Figure;
  /** Its value at the close before, if it has both parts. */
  before?: number | undefined;
  gain?: Figure;
  share?: Figure;
  shares?: Figure;
  cost?: Figure;
  /** Of its open lots whose day is known: the oldest, their shares, and these multiplied by their age in days. */
  lots?: { oldest: string; shares: number; days: number } | undefined;
};

export type Column = FigureColumn<Row> & {
  aggregate?: (rows: readonly Row[], previous: number | null, sameSymbol: boolean) => Partial<Row>;
};

export function column(
  key: string,
  title: string,
  format: Column['format'],
  get: Column['get'],
  options?: Pick<Column, 'phone' | 'aggregate'>,
): Column {
  return { key, title, format, get, ...options };
}

/** The number of a figure, without the reason for what it lacks. */
export const amount = (value: Figure | undefined) => (typeof value === 'object' ? value.value : (value ?? null));

/** The number of a figure that lacks nothing. A sum that leaves something out is as unknown as what it leaves out. */
export const complete = (value: Figure) => (typeof value === 'number' || value.reported ? amount(value) : null);

export const zeroCost = 'Cost is zero.';

export function figure(value: number | null | undefined, unavailable: string, partial?: string): Figure {
  if (value == null || !Number.isFinite(value)) {
    return { value: null, reason: partial ? `${unavailable} ${partial}` : unavailable };
  }
  return partial ? { value, reason: partial } : value;
}

/** What is added up over rows. */
const summed = ['value', 'gain', 'cost', 'dayChange', 'overnightDollars', 'sinceOpenDollars', 'shares'] as const;

/** A row of which no sum has anything, so that each of them names it as left out. */
export function missingRow(name: string, reason: string): Row {
  const none = figure(null, reason);
  return Object.assign({ name, value: none }, ...summed.map((metric) => ({ [metric]: none })));
}

export function sum(rows: readonly Row[], metric: (typeof summed)[number]) {
  let amount: number | null = null;
  const missing: string[] = [];
  for (const row of rows) {
    const value = row[metric];
    if (typeof value === 'number') amount = (amount ?? 0) + value;
    else if (value !== undefined) missing.push(row.name);
  }
  return { amount, partial: missing.length ? `Omitted: ${missing.join(', ')}.` : undefined };
}

export function ratio(amount: Figure | null | undefined, basis: Figure | null | undefined) {
  return typeof amount === 'number' && typeof basis === 'number' && Number.isFinite(basis) && basis !== 0
    ? amount / basis
    : null;
}

export function sumFigure(rows: readonly Row[], field: Parameters<typeof sum>[1] = 'value', reason?: string) {
  const { amount, partial } = sum(rows, field);
  return figure(amount, reason ?? 'No usable value sum.', partial);
}

export function common(rows: readonly Row[], get: Column['get']) {
  const first = rows[0] && get(rows[0]);
  return typeof first === 'number' && rows.every((row) => get(row) === first)
    ? first
    : figure(null, 'No common figure across accounts.');
}
