import { isDeepStrictEqual } from 'node:util';
import type { EnteredCost } from '../core/lots.ts';
import { readTransactions, type Transaction } from '../core/transactions.ts';

type Position = { symbol: string; quantity: number; cost: number | null; currency: string };
type Holding = Position & { value: number | null };
type OpenLot = Position & { acquired: string | null };
/** The day under which the broker lists a row, if that isn't the row's own: a correction can come months later. */
type Listed = { listed?: string };
type ClosedLot = OpenLot & Listed & { key: string; closed: string; proceeds: number | null };

/** Only a complete list says that anything absent is no longer held. */
type Snapshot<T> = { complete: boolean; rows: T[] };

const taxTypes = ['taxable', 'deferred', 'free'] as const;
type TaxType = (typeof taxTypes)[number] | null;

export function isTaxType(value: unknown): value is TaxType {
  return value === null || taxTypes.includes(value as (typeof taxTypes)[number]);
}

type Days = { from: string; to: string };

export type Statement = {
  type: 'statement';
  source: string;
  day: string;
  account: { id: string; portfolio: string; name: string; taxType: TaxType };
  holdings: Snapshot<Holding>;
  cash: { currency: string; amount: number }[] | null;
  /** The days of which every transaction and sold lot is here. Without it they aren't stored. */
  covers?: Days | null;
  /** Not if a row could not be read: then nothing that is stored is taken away for being absent. */
  transactionsComplete?: boolean;
  transactions: (Transaction & Listed & { key: string })[];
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

function sum(a: number | null, b: number | null, at: string): number | null {
  return a === null || b === null ? null : finite(a + b, at);
}

function holdings(value: unknown): Snapshot<Holding> {
  const { complete, rows } = snapshot(value, 'holdings', (row, at) => ({
    ...position(row, at),
    value: amount(row.value, `${at}.value`),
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
  }
  return { complete, rows: [...bySymbol.values()].filter((row) => row.quantity !== 0) };
}

function listed(row: Row, at: string): Listed {
  return row.listed === undefined ? {} : { listed: day(row.listed, `${at}.listed`) };
}

function covered(value: unknown): Days | null {
  if (value === undefined || value === null) return null;
  const { from, to } = record(value, 'covers');
  const days = { from: day(from, 'covers.from'), to: day(to, 'covers.to') };
  if (days.from > days.to) throw new Error('covers.from must not be after covers.to');
  return days;
}

function transactions(value: unknown, account: string): Statement['transactions'] {
  // Read one at a time so sorting by day cannot separate a transaction from its key.
  const result = keyed(value, 'transactions', (row, at) => {
    const added = { key: text(row.key, `${at}.key`), ...listed(row, at) };
    try {
      const [transaction] = readTransactions([{ ...row, account }]);
      if (transaction) return { ...transaction, ...added };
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
  const covers = covered(row.covers);
  const history = {
    transactions: transactions(row.transactions, id),
    closedLots: keyed(row.closedLots, 'closedLots', (item, at) => ({
      ...lot(item, at),
      key: text(item.key, `${at}.key`),
      closed: day(item.closed, `${at}.closed`),
      proceeds: amount(item.proceeds, `${at}.proceeds`),
      ...listed(item, at),
    })).filter((row) => row.quantity !== 0),
  };
  const days = [
    ...history.transactions.map((one) => one.listed ?? one.date),
    ...history.closedLots.map((one) => one.listed ?? one.closed),
  ];
  if (covers && days.some((one) => one < covers.from || one > covers.to))
    throw new Error('covers lacks the day of a row');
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
    cash:
      row.cash === null
        ? null
        : rows(row.cash, 'cash', (item, at) => ({
            currency: text(item.currency, `${at}.currency`),
            amount: finite(item.amount, `${at}.amount`),
          })),
    openLots: { complete: openLots.complete, rows: openLots.rows.filter((row) => row.quantity !== 0) },
    covers,
    ...(row.transactionsComplete === false && { transactionsComplete: false }),
    ...history,
  };
}
