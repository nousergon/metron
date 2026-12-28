import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects } from 'hyparquet';

type Price = {
  day: string;
  close: number;
  dividend: number | null;
  split: number | null;
  spin_off: number | null;
  source: string;
};

type Collector = { currency: string; first: string; last: string };
export type History = Collector & { rows: Price[] };

type Details = { name: string; kind: string; sector: string | null; currency: string; last: string; problem?: string };
type Quote = {
  last: number;
  at: string;
  day: string;
  previous: number;
  previous_day: string;
  currency: string;
  suspect?: boolean;
};

function checkName(name: string): void {
  if (!name || name === '.' || name === '..' || /[/\\]/.test(name) || name.includes('\0')) {
    throw new Error('Invalid symbol or currency');
  }
}

async function openFile<T>(type: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw new Error(`Cannot read ${type}`);
  }
}

function checkCurrency(value: unknown, type: string): void {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${type} missing currency`);
}

async function header(folder: string, type: 'portfolio' | 'rates', name: string) {
  checkName(name);
  const file = await openFile(type, () => asyncBufferFromFile(join(folder, type, `${name}.parquet`)));
  if (!file) return null;
  const metadata = await parquetMetadataAsync(file).catch(() => {
    throw new Error(`Cannot read ${type} parquet metadata`);
  });
  for (const column of ['day', 'close', 'dividend', 'split', 'spin_off', 'source']) {
    if (!metadata.schema.some((field) => field.name === column)) throw new Error(`${type} missing column ${column}`);
  }
  const entry = metadata.key_value_metadata?.find(({ key }) => key === 'collector');
  let collector: Collector;
  try {
    collector = JSON.parse(entry?.value ?? '{}');
  } catch {
    throw new Error(`Invalid ${type} collector metadata`);
  }
  checkCurrency(collector?.currency, type);
  return { file, metadata, collector };
}

async function prices(folder: string, type: 'portfolio' | 'rates', name: string): Promise<History | null> {
  const info = await header(folder, type, name);
  if (!info) return null;
  const { file, metadata, collector } = info;
  const data = await parquetReadObjects({
    file,
    metadata,
    compressors: { ZSTD: (bytes) => zstdDecompressSync(bytes) },
  }).catch(() => {
    throw new Error(`Cannot read ${type} parquet rows`);
  });
  function number(value: unknown, column: string): number {
    if (typeof value === 'bigint') return Number(value);
    if (typeof value !== 'number') throw new Error(`Invalid ${type} column ${column}`);
    return value;
  }
  const rows = data.map(({ day, close, dividend, split, spin_off, source }) => {
    if (day instanceof Date && Number.isFinite(day.getTime())) day = day.toISOString().slice(0, 10);
    if (typeof day !== 'string' || !day) throw new Error(`Invalid ${type} day`);
    if (typeof source !== 'string' || !source) throw new Error(`Invalid ${type} source`);
    return {
      day,
      close: number(close, 'close'),
      dividend: dividend == null ? null : number(dividend, 'dividend'),
      split: split == null ? null : number(split, 'split'),
      spin_off: spin_off == null ? null : number(spin_off, 'spin_off'),
      source,
    };
  });
  rows.sort((a, b) => a.day.localeCompare(b.day));
  if (rows.some((row, i) => row.day === rows[i - 1]?.day)) throw new Error(`${type} duplicate day`);
  return { ...collector, rows };
}

export function history(folder: string, symbol: string) {
  return prices(folder, 'portfolio', symbol);
}

export function rate(folder: string, currency: string) {
  return prices(folder, 'rates', currency);
}

/** One return per row after the first. A bad close also rules out using it as the next day's base. */
export function dayReturns({ rows }: History, { dividends }: { dividends: boolean }): (number | null)[] {
  return rows.slice(1).map((row, i) => {
    const previous = rows[i]?.close;
    const split = row.split ?? 1;
    const spin = row.spin_off ?? 1;
    if (!previous || previous <= 0 || row.close <= 0 || split <= 0 || spin <= 0) return null;
    const dividend = dividends ? (row.dividend ?? 0) : 0;
    const change = ((row.close + dividend) * split * spin) / previous - 1;
    return Number.isFinite(change) ? change : null;
  });
}

async function entries<T extends { currency: string }>(
  folder: string,
  file: string,
  key: string,
): Promise<Record<string, T> | null> {
  const text = await openFile(file, () => readFile(join(folder, file), 'utf8'));
  if (text === null) return null;
  let items: Record<string, T>;
  try {
    items = JSON.parse(text)?.[key];
  } catch {
    throw new Error(`Invalid JSON in ${file}`);
  }
  if (!items || typeof items !== 'object' || Array.isArray(items)) throw new Error(`${file} missing ${key}`);
  for (const [symbol, item] of Object.entries(items)) {
    checkName(symbol);
    checkCurrency(item?.currency, file);
  }
  return items;
}

export async function about(folder: string) {
  const symbols = await entries<Details>(folder, 'portfolio.json', 'symbols');
  return symbols && { symbols };
}

export async function quotes(folder: string) {
  const quotes = await entries<Quote>(folder, 'quotes.json', 'quotes');
  if (!quotes) return null;
  const otherCurrency: string[] = [];
  for (const [symbol, quote] of Object.entries(quotes)) {
    const info = await header(folder, 'portfolio', symbol);
    if (info && info.collector.currency !== quote.currency) {
      otherCurrency.push(symbol);
      delete quotes[symbol];
    }
  }
  return { quotes, otherCurrency };
}
