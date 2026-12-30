import { readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { asyncBufferFromFile, parquetReadObjects } from 'hyparquet';

function inside(folder: string, path: string) {
  const part = relative(folder, path);
  return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`);
}

async function filePath(folder: string, name: unknown, kind: string) {
  if (typeof name !== 'string' || !name || isAbsolute(name) || !inside(folder, resolve(folder, name))) {
    throw new Error(`Invalid ${kind} path`);
  }
  const path = await realpath(join(folder, name)).catch((error) => {
    if (error.code === 'ENOENT') throw new Error(`Missing ${kind} file`);
    throw new Error(`Cannot read ${kind} path`);
  });
  if (!inside(folder, path)) throw new Error(`Invalid ${kind} path`);
  return path;
}

async function newestJson(folder: string, directory: string, kind: string) {
  const files = await readdir(join(folder, directory)).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw new Error(`Cannot read ${kind} directory`);
  });
  let newest: { file: string; number: bigint } | undefined;
  for (const file of files) {
    const digits = /^(\d+)\.json$/.exec(file)?.[1];
    if (!digits) continue;
    const number = BigInt(digits);
    if (!newest || number > newest.number) newest = { file, number };
  }
  if (!newest) return null;
  const root = await realpath(folder).catch(() => {
    throw new Error('Cannot read data folder');
  });
  const record = await filePath(root, join(directory, newest.file), kind);
  const bytes = await readFile(record).catch(() => {
    throw new Error(`Cannot read ${kind}`);
  });
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { root, data: JSON.parse(text) };
  } catch {
    throw new Error(`Invalid ${kind} JSON`);
  }
}

async function latest(folder: string) {
  const file = await newestJson(folder, join('panel', 'published'), 'publication');
  if (!file) return null;
  const { root, data: publication } = file;
  const day = publication?.day;
  if (typeof day !== 'string' || !day) throw new Error('Publication missing day');
  const name = publication.files?.contributions ?? publication.contributions;
  return { day, path: await filePath(root, name, 'contributions') };
}

export async function members(folder: string, index: string) {
  const publication = await latest(folder);
  if (!publication) return null;
  const file = await asyncBufferFromFile(publication.path).catch(() => {
    throw new Error('Cannot open contributions file');
  });
  const data = await parquetReadObjects({
    file,
    compressors: { ZSTD: (bytes) => zstdDecompressSync(bytes) },
  }).catch(() => {
    throw new Error('Cannot read contributions parquet');
  });
  const rows = [];
  const seen = new Set<string>();
  for (const row of data) {
    if (row.index !== index) continue;
    const { ticker, weight, return: result } = row;
    if (typeof ticker !== 'string' || !ticker) throw new Error('Invalid contributions ticker');
    if (seen.has(ticker)) throw new Error('Duplicate contributions ticker');
    seen.add(ticker);
    if (typeof weight !== 'number' || !Number.isFinite(weight)) throw new Error('Invalid contributions weight');
    if (result != null && (typeof result !== 'number' || !Number.isFinite(result))) {
      throw new Error('Invalid contributions return');
    }
    rows.push({ symbol: ticker, weight, return: result ?? null });
  }
  return rows.length ? { day: publication.day, rows } : null;
}

export type SectorMembers = {
  day: string;
  rows: readonly { symbol: string; sector: string | null; weight: number }[];
};

export async function sectorMembers(folder: string, index: string): Promise<SectorMembers | null> {
  const file = await newestJson(folder, 'members', 'members');
  if (!file) return null;
  if (!Array.isArray(file.data)) throw new Error('Invalid members list');
  const rows = [];
  const seen = new Set<string>();
  let day: string | undefined;
  for (const row of file.data) {
    if (typeof row?.index !== 'string' || !row.index.trim()) throw new Error('Invalid member index');
    if (row.index !== index) continue;
    const { symbol, sector, weight, as_of } = row;
    if (typeof symbol !== 'string' || !symbol.trim()) throw new Error('Invalid member symbol');
    if (seen.has(symbol)) throw new Error('Duplicate index member');
    seen.add(symbol);
    if (sector !== null && typeof sector !== 'string') throw new Error('Invalid member sector');
    if (!Number.isFinite(weight) || weight < 0 || weight > 100) throw new Error('Invalid member weight');
    if (
      typeof as_of !== 'string' ||
      !/^\d{4}-\d\d-\d\d$/.test(as_of) ||
      !Number.isFinite(Date.parse(as_of)) ||
      new Date(as_of).toISOString().slice(0, 10) !== as_of ||
      (day && day !== as_of)
    )
      throw new Error('Invalid member day');
    day = as_of;
    rows.push({ symbol, sector, weight: weight / 100 });
  }
  return day ? { day, rows } : null;
}
