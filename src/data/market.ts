import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects } from 'hyparquet';
import { newYorkDay } from '../core/prices-now.ts';
import type { TradingPrice } from '../core/trading.ts';
import { isDay } from '../core/trading-days.ts';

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
export type Quote = {
  last: number;
  at: string;
  day: string;
  previous: number;
  previous_day: string;
  open?: number | null;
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
  /** What a price is divided by. */
  function factor(value: unknown, column: string): number {
    const one = number(value, column);
    if (one <= 0) throw new Error(`Invalid ${type} column ${column}`);
    return one;
  }
  const rows = data.map(({ day, close, high, low, volume, dividend, split, spin_off, source }) => {
    if (day instanceof Date && Number.isFinite(day.getTime())) day = day.toISOString().slice(0, 10);
    if (typeof day !== 'string' || !isDay(day)) throw new Error(`Invalid ${type} day`);
    if (typeof source !== 'string' || !source) throw new Error(`Invalid ${type} source`);
    return {
      day,
      close: number(close, 'close'),
      high: high == null ? null : number(high, 'high'),
      low: low == null ? null : number(low, 'low'),
      volume: volume == null ? null : number(volume, 'volume'),
      dividend: dividend == null ? null : number(dividend, 'dividend'),
      split: split == null ? null : factor(split, 'split'),
      spin_off: spin_off == null ? null : factor(spin_off, 'spin_off'),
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

/** Quotes with valid prices for symbols in `files`, in the currency of their history if known. */
export async function quotes(folder: string, files: ReadonlyMap<string, History | null>, saved?: SavedQuotes) {
  const quotes = saved?.quotes ?? (await entries<Quote>(folder, 'quotes.json', 'quotes'));
  return (
    quotes &&
    Object.entries(quotes).filter(([symbol, quote]) => {
      if (!hasPrices(quote)) return false;
      const file = files.get(symbol);
      return file ? file.currency === quote.currency : files.has(symbol);
    })
  );
}

/** Quotes of one day, as they stood at the newest time in their file. */
export type SavedQuotes = { day: string; now: string; quotes: Record<string, Quote> };

const hour = 3_600_000;

/** The moment of a time as the collector writes it, in UTC. None for a day that no calendar has. */
function moment(at: unknown): number | null {
  if (typeof at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(at)) return null;
  const ms = Date.parse(at);
  // JavaScript reads February 30 as a day in March.
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(at.slice(0, 19)) ? ms : null;
}

/**
 * Whether a quote is of its day. An American symbol has no dot, and its day is the one in New York. The day of another
 * exchange is the one somewhere on earth, because the file doesn't say where.
 */
function isOfItsDay(symbol: string, { at, day }: Quote): boolean {
  const ms = moment(at);
  if (ms === null) return false;
  if (!symbol.includes('.')) return newYorkDay(String(at)) === day;
  return [-12, 0, 14].some((zone) => new Date(ms + zone * hour).toISOString().slice(0, 10) === day);
}

/** Whether the prices of a quote are numbers that a price can be. */
function hasPrices({ last, previous, open }: Quote): boolean {
  const isPrice = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0;
  return isPrice(last) && isPrice(previous) && (open === undefined || open === null || isPrice(open));
}

/**
 * A saved file of the form of `quotes.json`. Its own newest time is now, so it gives the same on any later day. One bad
 * quote fails the file, since a comparison with it would replace a good one.
 */
export async function savedQuotes(path: string): Promise<SavedQuotes> {
  const quotes = (await entries<Quote>(dirname(path), basename(path), 'quotes')) ?? {};
  const all = Object.values(quotes);
  const [day, ...others] = new Set(all.map((one) => one.day));
  if (
    !day ||
    others.length ||
    !Object.entries(quotes).every(([symbol, one]) => hasPrices(one) && isOfItsDay(symbol, one))
  )
    throw new Error('The quotes are not whole and of one day');
  const newest = Math.max(...all.map(({ at }) => Date.parse(at)));
  return { day, now: new Date(newest).toISOString(), quotes };
}
