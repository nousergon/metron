import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects } from 'hyparquet';
import type { TradingPrice } from '../core/trading.ts';
import { isDay, marketDate } from '../parts/positions.ts';

export { dayReturns } from '../core/growth.ts';

type Price = TradingPrice & {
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

/** Not every symbol can: a bond's may hold a slash. */
export function canNameFile(name: string): boolean {
  return !!name && name !== '.' && name !== '..' && !/[/\\\0]/.test(name);
}

function checkName(name: string): void {
  if (!canNameFile(name)) throw new Error('Invalid symbol or currency');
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

function marketPath(folder: string, type: 'portfolio' | 'rates', name: string) {
  checkName(name);
  return join(folder, type, `${name}.parquet`);
}

async function prices(path: string, type: 'portfolio' | 'rates'): Promise<History | null> {
  const file =
    type === 'portfolio'
      ? await openFile(type, async () => new Uint8Array(await fs.readFile(path)).buffer)
      : await openFile(type, () => asyncBufferFromFile(path));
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
  const data = await parquetReadObjects({
    file,
    metadata,
    compressors: { ZSTD: (bytes) => zstdDecompressSync(bytes) },
  }).catch(() => {
    throw new Error(`Cannot read ${type} parquet rows`);
  });
  function number(value: unknown, column: string): number {
    if (typeof value === 'bigint') return Number(value);
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`Invalid ${type} column ${column}`);
    return value;
  }
  const rows = data.map(({ day, close, high, low, volume, dividend, split, spin_off, source }) => {
    if (day instanceof Date && Number.isFinite(day.getTime())) day = day.toISOString().slice(0, 10);
    if (typeof day !== 'string' || !day) throw new Error(`Invalid ${type} day`);
    if (typeof source !== 'string' || !source) throw new Error(`Invalid ${type} source`);
    return {
      day,
      close: number(close, 'close'),
      high: high == null ? null : number(high, 'high'),
      low: low == null ? null : number(low, 'low'),
      volume: volume == null ? null : number(volume, 'volume'),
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

const histories = new Map<string, { version: string; reading: Promise<History | null> }>();

export async function history(folder: string, symbol: string) {
  const path = marketPath(folder, 'portfolio', symbol);
  const file = await openFile('portfolio', () => fs.stat(path, { bigint: true }));
  if (!file) {
    histories.delete(path);
    return null;
  }
  const version = `${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
  const cached = histories.get(path);
  if (cached?.version === version) return cached.reading;
  const reading = prices(path, 'portfolio');
  histories.set(path, { version, reading });
  try {
    return await reading;
  } catch (error) {
    if (histories.get(path)?.reading === reading) histories.delete(path);
    throw error;
  }
}

export async function rate(folder: string, currency: string) {
  return prices(marketPath(folder, 'rates', currency), 'rates');
}

async function entries<T extends { currency: string }>(
  folder: string,
  file: string,
  key: string,
): Promise<Record<string, T> | null> {
  const text = await openFile(file, () => fs.readFile(join(folder, file), 'utf8'));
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

export type SavedQuotes = { day: string; now: string; quotes: Record<string, Quote> };

/** A file like `quotes.json` of one day, and the newest time in it. That time takes the place of the clock. */
export async function savedQuotes(path: string): Promise<SavedQuotes> {
  const quotes = await entries<Quote>(dirname(path), basename(path), 'quotes');
  const all = Object.values(quotes ?? {});
  const [day, ...others] = new Set(all.map((one) => one.day));
  // Without its zone, a time is another one on another computer.
  const times = all
    .map(({ at }) => (/(Z|[+-]\d\d:\d\d)$/.test(at) ? Date.parse(at) : Number.NaN))
    .filter(Number.isFinite);
  const now = times.length ? new Date(times.reduce((a, b) => Math.max(a, b))) : null;
  if (!quotes || !isDay(day) || others.length || !now || marketDate.format(now) !== day) {
    throw new Error('The quotes have no time of their day, or more than one day');
  }
  if (!all.every(({ last }) => Number.isFinite(last) && last > 0)) throw new Error('A quote has no price');
  return { day, now: now.toISOString(), quotes };
}

/**
 * The quotes of the symbols in `files`, without one in another currency than the prices of its file. They are those of
 * the folder unless there are saved ones.
 */
export async function quotes(folder: string, files: ReadonlyMap<string, History | null>, saved?: SavedQuotes) {
  const quotes = saved ? saved.quotes : await entries<Quote>(folder, 'quotes.json', 'quotes');
  return (
    quotes &&
    Object.entries(quotes).filter(([symbol, { currency }]) => {
      const file = files.get(symbol);
      return file ? file.currency === currency : files.has(symbol);
    })
  );
}
