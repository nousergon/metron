import { isDeepStrictEqual } from 'node:util';
import type { EnteredCost } from '../core/lots.ts';
import { readTransactions, type Transaction } from '../core/transactions.ts';

type Position = { symbol: string; quantity: number; cost: number | null; currency: string };
/** `several` says that rows of one symbol disagree. It is stored too, so that it isn't taken for no answer. */
const kinds = ['stock', 'fund', 'bond', 'option', 'crypto', 'several'] as const;
/** What the broker says, for a holding that the price files don't know. */
type Said = { name?: string; kind?: (typeof kinds)[number] };
type Holding = Position & Said & { value: number | null };
type OpenLot = Position & { acquired: string | null };
type ClosedLot = OpenLot & { key: string; closed: string; proceeds: number | null };

/** Only a complete list says that anything absent is no longer held. */
type Snapshot<T> = { complete: boolean; rows: T[] };

const taxTypes = ['taxable', 'deferred', 'free'] as const;
type TaxType = (typeof taxTypes)[number] | null;

export function isTaxType(value: unknown): value is TaxType {
  return value === null || taxTypes.includes(value as (typeof taxTypes)[number]);
}

type Cash = { currency: string; amount: number };

export type Statement = {
  type: 'statement';
  source: string;
  day: string;
  account: { id: string; portfolio: string; name: string; taxType: TaxType };
  holdings: Snapshot<Holding>;
  cash: Cash[] | null;
  /** What the broker says that holdings and cash are worth together. */
  total?: Cash | null;
  transactions: (Transaction & { key: string })[];
  openLots: Snapshot<OpenLot>;
  closedLots: ClosedLot[];
};

export type Evening = {
  type: 'evening';
  account: string;
  day: string;
  value: number | null;
  cost: number | null;
  cash: number | null;
  shares: Record<string, number> | null;
};

export type Cost = EnteredCost & { type: 'cost' };

type Row = Record<string, unknown>;
type Reader<T> = (row: Row, at: string) => T;

function record(value: unknown, at: string): Row {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${at} must be an object`);
  return value as Row;
}

function text(value: unknown, at: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${at} must be a non-empty string`);
  return value;
}

function day(value: unknown, at: string): string {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value);
    if (Number.isFinite(date.getTime()) && date.toISOString().startsWith(value)) return value;
  }
  throw new Error(`${at} must be a real day in YYYY-MM-DD form`);
}

function finite(value: unknown, at: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${at} must be a finite number`);
  return value;
}

function amount(value: unknown, at: string): number | null {
  return value === null ? null : finite(value, at);
}

const cashOf: Reader<Cash> = (row, at) => ({
  currency: text(row.currency, `${at}.currency`),
  amount: finite(row.amount, `${at}.amount`),
});

function rows<T>(value: unknown, list: string, read: Reader<T>): T[] {
  if (!Array.isArray(value)) throw new Error(`${list} must be an array`);
  return Array.from(value, (one, index) => {
    const at = `${list}[${index}]`;
    return read(record(one, at), at);
  });
}

function keyed<T extends { key: string }>(value: unknown, list: string, read: Reader<T>): T[] {
  const seen = new Map<string, T>();
  return rows(value, list, read).filter((row, index) => {
    const previous = seen.get(row.key);
    if (previous) {
      if (!isDeepStrictEqual(previous, row)) throw new Error(`${list}[${index}].key conflicts with an earlier row`);
      return false;
    }
    seen.set(row.key, row);
    return true;
  });
}

function snapshot<T>(value: unknown, list: string, read: Reader<T>): Snapshot<T> {
  const { complete, rows: items } = record(value, list);
  if (typeof complete !== 'boolean') throw new Error(`${list}.complete must be a boolean`);
  return { complete, rows: rows(items, `${list}.rows`, read) };
}

function position(row: Row, at: string): Position {
  return {
    symbol: text(row.symbol, `${at}.symbol`),
    quantity: finite(row.quantity, `${at}.quantity`),
    cost: amount(row.cost, `${at}.cost`),
    currency: text(row.currency, `${at}.currency`),
  };
}

function lot(row: Row, at: string): OpenLot {
  return { ...position(row, at), acquired: row.acquired === null ? null : day(row.acquired, `${at}.acquired`) };
}

/** What the broker doesn't say is left out, so that a holding looks the same before and after it was stored. */
function said(row: Row, at: string): Said {
  // A kind that we have no word for is unknown, and no reason to refuse the holding.
  const kind = kinds.find((one) => one === row.kind);
  return { ...(row.name != null && { name: text(row.name, `${at}.name`) }), ...(kind && { kind }) };
}

/** What two rows of one symbol say together. Once they disagreed on the kind, no third row brings one back. */
export function together(a: Said, b: Said): Said {
  const name = a.name ?? b.name;
  const kind = a.kind && b.kind && a.kind !== b.kind ? 'several' : (a.kind ?? b.kind);
  return { ...(name && { name }), ...(kind && { kind }) };
}

function sum(a: number | null, b: number | null, at: string): number | null {
  return a === null || b === null ? null : finite(a + b, at);
}

function holdings(value: unknown): Snapshot<Holding> {
  const { complete, rows } = snapshot(value, 'holdings', (row, at) => ({
    ...position(row, at),
    value: amount(row.value, `${at}.value`),
    ...said(row, at),
  }));
  const bySymbol = new Map<string, Holding>();
  for (const [index, row] of rows.entries()) {
    if (row.quantity === 0) continue;
    const previous = bySymbol.get(row.symbol);
    if (!previous) {
      bySymbol.set(row.symbol, row);
      continue;
    }
    const at = `holdings.rows[${index}]`;
    if (previous.currency !== row.currency) throw new Error(`${at}.currency differs for the same symbol`);
    previous.quantity = finite(previous.quantity + row.quantity, `${at}.quantity`);
    previous.cost = sum(previous.cost, row.cost, `${at}.cost`);
    previous.value = sum(previous.value, row.value, `${at}.value`);
    Object.assign(previous, together(previous, row));
  }
  return { complete, rows: [...bySymbol.values()].filter((row) => row.quantity !== 0) };
}

function transactions(value: unknown, account: string): Statement['transactions'] {
  // Read one at a time so sorting by day cannot separate a transaction from its key.
  const result = keyed(value, 'transactions', (row, at) => {
    const key = text(row.key, `${at}.key`);
    try {
      const [transaction] = readTransactions([{ ...row, account }]);
      if (transaction) return { ...transaction, key };
    } catch (error) {
      const field = error instanceof Error && /field "([^"]+)"/.exec(error.message);
      if (field) throw new Error(`${at}.${field[1]} is invalid`);
    }
    throw new Error(`${at} is invalid`);
  });
  return result.sort((a, b) => a.date.localeCompare(b.date));
}

function shares(value: unknown): Evening['shares'] {
  if (value === null) return null;
  const entries = Object.entries(record(value, 'shares')).map(([symbol, quantity], index) => {
    const at = `shares[${index}]`;
    return [text(symbol, `${at}.symbol`), finite(quantity, `${at}.quantity`)] as const;
  });
  return Object.fromEntries(entries.filter(([, quantity]) => quantity !== 0));
}

/** Reads one source's account statement or a previously recorded evening. */
export function readLine(value: unknown): Statement | Evening | Cost {
  const row = record(value, 'line');
  const { type } = row;
  if (type === 'evening') {
    return {
      type,
      account: text(row.account, 'account'),
      day: day(row.day, 'day'),
      value: amount(row.value, 'value'),
      cost: amount(row.cost, 'cost'),
      cash: amount(row.cash, 'cash'),
      shares: shares(row.shares),
    };
  }
  if (type === 'cost') {
    const date = day(row.date, 'date');
    const acquired = day(row.acquired, 'acquired');
    const costPerShare = finite(row.costPerShare, 'costPerShare');
    if (acquired > date) throw new Error('acquired must not be after date');
    // A gift can have cost nothing.
    if (costPerShare < 0) throw new Error('costPerShare must not be below zero');
    return {
      type,
      account: text(row.account, 'account'),
      symbol: text(row.symbol, 'symbol'),
      date,
      acquired,
      costPerShare,
    };
  }
  if (type !== 'statement') throw new Error('type must be statement, evening or cost');
  const account = record(row.account, 'account');
  const id = text(account.id, 'account.id');
  const { taxType } = account;
  if (!isTaxType(taxType)) throw new Error('account.taxType is invalid');
  const openLots = snapshot(row.openLots, 'openLots', lot);
  return {
    type,
    source: text(row.source, 'source'),
    day: day(row.day, 'day'),
    account: {
      id,
      portfolio: text(account.portfolio, 'account.portfolio'),
      name: text(account.name, 'account.name'),
      taxType,
    },
    holdings: holdings(row.holdings),
    cash: row.cash === null ? null : rows(row.cash, 'cash', cashOf),
    total: row.total == null ? null : cashOf(record(row.total, 'total'), 'total'),
    transactions: transactions(row.transactions, id),
    openLots: { complete: openLots.complete, rows: openLots.rows.filter((row) => row.quantity !== 0) },
    closedLots: keyed(row.closedLots, 'closedLots', (item, at) => ({
      ...lot(item, at),
      key: text(item.key, `${at}.key`),
      closed: day(item.closed, `${at}.closed`),
      proceeds: amount(item.proceeds, `${at}.proceeds`),
    })).filter((row) => row.quantity !== 0),
  };
}
