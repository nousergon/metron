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

async function latest(folder: string) {
  const directory = join('panel', 'published');
  const files = await readdir(join(folder, directory)).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw new Error('Cannot read panel publications');
  });
  let newest: { file: string; number: bigint } | undefined;
  for (const file of files) {
    const digits = /^(\d+)\.json$/.exec(file)?.[1];
    if (!digits) continue;
    const number = BigInt(digits);
    if (!newest || number > newest.number) newest = { file, number };
  }
  if (!newest) return null;
  const root = await realpath(folder);
  const record = await filePath(root, join(directory, newest.file), 'publication');
  const text = await readFile(record, 'utf8').catch(() => {
    throw new Error('Cannot read publication');
  });
  let publication: { day?: unknown; files?: { contributions?: unknown }; contributions?: unknown };
  try {
    publication = JSON.parse(text);
  } catch {
    throw new Error('Invalid publication JSON');
  }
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
