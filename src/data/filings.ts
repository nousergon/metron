import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects } from 'hyparquet';
import { type Fact, type Facts, filingDay, needed, reportsAbroad } from '../core/company.ts';

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${name}`);
  return value as Record<string, unknown>;
}

async function index(folder: string, name: string) {
  try {
    return record(JSON.parse(await readFile(join(folder, name), 'utf8')), name);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw new Error(`Cannot read ${name}`);
  }
}

function entryValue(entry: unknown, key: 'ticker' | 'company') {
  if (typeof entry !== 'object') return entry;
  const object = record(entry, 'security entry');
  return object[key] ?? (key === 'ticker' ? object.symbol : undefined) ?? object.value;
}

function newest(history: unknown, key: 'ticker' | 'company') {
  if (history === undefined) return undefined;
  const entries = Array.isArray(history)
    ? history.map((entry: unknown) => {
        const from = entry && typeof entry === 'object' ? record(entry, 'security entry').from : undefined;
        return [from === undefined ? '' : date(from), entry] as const;
      })
    : Object.entries(record(history, 'security history')).map(([from, entry]) => [date(from), entry] as const);
  let newest: { from: string; value: string | number } | undefined;
  for (const [from, entry] of entries) {
    const value = entryValue(entry, key);
    if (
      !(typeof value === 'string' && value) &&
      !(key === 'company' && typeof value === 'number' && Number.isSafeInteger(value))
    ) {
      throw new Error('Invalid security entry');
    }
    if (!newest || from >= newest.from) newest = { from, value };
  }
  return newest?.value;
}

async function companyId(folder: string, symbol: string) {
  const filings = await index(folder, 'filings.json');
  if (filings && Object.hasOwn(filings, 'others')) {
    const others = record(filings.others, 'filings index');
    if (Object.hasOwn(others, symbol)) {
      const id = entryValue(others[symbol], 'company');
      if (id === undefined) throw new Error('Invalid company');
      return id;
    }
  }
  const data = await index(folder, 'securities.json');
  if (!data) return undefined;
  const entries = Object.hasOwn(data, 'securities') ? record(data.securities, 'securities index') : data;
  for (const entry of Object.values(entries)) {
    const security = record(entry, 'security');
    if (newest(security.tickers, 'ticker') === symbol) return newest(security.companies, 'company');
  }
}

function date(value: unknown): string {
  if (value instanceof Date && Number.isFinite(value.getTime())) value = value.toISOString().slice(0, 10);
  if (typeof value !== 'string') throw new Error('Invalid filing date');
  filingDay(value);
  return value;
}

export async function facts(folder: string, symbol: string): Promise<Facts | null> {
  const id = await companyId(folder, symbol);
  if (id === undefined) return null;
  if (!(typeof id === 'string' && id) && !(typeof id === 'number' && Number.isSafeInteger(id))) {
    throw new Error('Invalid company');
  }
  if (/[/\\\0]/.test(String(id)) || id === '.' || id === '..') throw new Error('Invalid company');
  const file = await asyncBufferFromFile(join(folder, 'filings', `${id}.parquet`)).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw new Error('Cannot open filings parquet');
  });
  if (!file) return null;
  try {
    const metadata = await parquetMetadataAsync(file);
    const columns = ['concept', 'unit', 'start', 'end', 'value', 'form', 'filed'];
    if (columns.some((column) => !metadata.schema.some(({ name }) => name === column))) {
      throw new Error('Missing filings column');
    }
    const data = await parquetReadObjects({
      file,
      metadata,
      columns,
      compressors: { ZSTD: (bytes) => zstdDecompressSync(bytes) },
    });
    const rows: Fact[] = [];
    let abroad = false;
    let reportDay = '';
    for (const { concept, unit, start, end, value, form, filed } of data) {
      if (typeof concept !== 'string' || !concept || typeof form !== 'string' || !form) {
        throw new Error('Invalid filing');
      }
      if (reportsAbroad(form)) abroad = true;
      if (concept.startsWith('us-gaap:')) {
        const day = date(end);
        if (day > reportDay) reportDay = day;
      }
      if (!needed(concept)) continue;
      if (
        typeof unit !== 'string' ||
        !unit ||
        (typeof value !== 'number' && typeof value !== 'bigint') ||
        !Number.isFinite(Number(value))
      )
        throw new Error('Invalid fact');
      const from = start == null || start === '' ? null : date(start);
      const to = date(end);
      if (from && from > to) throw new Error('Invalid filing period');
      rows.push({ concept, unit, start: from, end: to, value: Number(value), form, filed: date(filed) });
    }
    // Keep the context of discarded rows out of the list of reported facts.
    if (reportDay) Object.defineProperty(rows, 'reportDay', { value: reportDay });
    if (abroad) Object.defineProperty(rows, 'abroad', { value: true });
    return rows;
  } catch {
    throw new Error('Cannot read filings parquet');
  }
}
