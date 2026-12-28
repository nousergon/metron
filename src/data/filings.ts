import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects } from 'hyparquet';
import { type Fact, type Facts, needed, reportsAbroad } from '../core/company.ts';

type Entry =
  | string
  | number
  | { ticker?: string; symbol?: string; company?: string | number; value?: string | number; from?: string };
type History = Entry[] | Record<string, Entry>;
type Security = { tickers: History; companies: History };

async function index<T>(folder: string, name: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(join(folder, name), 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw new Error(`Cannot read ${name}`);
  }
}

function newest(history: History | undefined) {
  if (!history) return;
  if (!Array.isArray(history)) return history[Object.keys(history).sort().at(-1) ?? ''];
  return history.reduce<Entry | undefined>((last, entry) => {
    if (typeof last === 'object' && typeof entry === 'object' && (last.from ?? '') > (entry.from ?? '')) return last;
    return entry;
  }, undefined);
}

async function companyId(folder: string, symbol: string) {
  const filings = await index<{ others?: Record<string, Entry> }>(folder, 'filings.json');
  let entry = filings?.others?.[symbol];
  if (entry === undefined) {
    const data = await index<{ securities?: Record<string, Security> }>(folder, 'securities.json');
    const entries = data?.securities ?? (data as Record<string, Security> | null);
    for (const security of Object.values(entries ?? {})) {
      const ticker = newest(security.tickers);
      if ((typeof ticker === 'object' ? (ticker.ticker ?? ticker.symbol ?? ticker.value) : ticker) === symbol) {
        entry = newest(security.companies);
        break;
      }
    }
  }
  return entry && typeof entry === 'object' ? (entry.company ?? entry.value) : entry;
}

function date(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value !== 'string' || !value) throw new Error('Invalid filing date');
  return value;
}

export async function facts(folder: string, symbol: string): Promise<Facts | null> {
  const id = await companyId(folder, symbol);
  if (id == null) return null;
  if (!id || /[/\\\0]/.test(String(id))) throw new Error('Invalid company');
  try {
    const file = await asyncBufferFromFile(join(folder, 'filings', `${id}.parquet`));
    const metadata = await parquetMetadataAsync(file);
    const data = await parquetReadObjects({
      file,
      metadata,
      columns: ['concept', 'unit', 'start', 'end', 'value', 'form', 'filed'],
      compressors: { ZSTD: (bytes) => zstdDecompressSync(bytes) },
    });
    const rows: Fact[] = [];
    let abroad = false;
    let reportDay = '';
    for (const { concept, unit, start, end, value, form, filed } of data) {
      if (typeof concept !== 'string' || typeof form !== 'string') throw new Error('Invalid filing');
      if (reportsAbroad(form)) abroad = true;
      if (concept.startsWith('us-gaap:')) {
        const day = date(end);
        if (day > reportDay) reportDay = day;
      }
      if (!needed(concept)) continue;
      if (typeof unit !== 'string' || (typeof value !== 'number' && typeof value !== 'bigint'))
        throw new Error('Invalid fact');
      rows.push({
        concept,
        unit,
        start: start ? date(start) : null,
        end: date(end),
        value: Number(value),
        form,
        filed: date(filed),
      });
    }
    // Keep the context of discarded rows out of the list of reported facts.
    if (reportDay) Object.defineProperty(rows, 'reportDay', { value: reportDay });
    if (abroad) Object.defineProperty(rows, 'abroad', { value: true });
    return rows;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw new Error('Cannot read filings parquet');
  }
}
