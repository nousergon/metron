import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { heldSymbols } from '../core/held-symbols.ts';
import type { Db } from '../store/db.ts';

/** Another program never reads a half-written file: the new one takes the old one's place once it is complete. */
async function replace(path: string, text: string, write: typeof writeFile) {
  const next = `${path}.${process.pid}.new`;
  try {
    await write(next, text, { flush: true });
    await rename(next, path);
  } catch (error) {
    await rm(next, { force: true });
    throw error;
  }
}

export class FilesError extends Error {}

/** Writes what other programs need to know of the stored portfolios into a folder that they read. */
export async function writeFiles(db: Db, folder: string, write: typeof writeFile = writeFile) {
  let at = 'reading holdings';
  try {
    const { rows } = await db.query<{ symbol: string; quantity: number; currency: string }>(
      'select symbol, quantity, currency from holding',
    );
    const { list, leftOut } = heldSymbols(rows);
    at = 'no holdings';
    // An empty list would stop all prices.
    if (!list.holdings.length) throw new Error();
    at = 'writing holdings_universe.json';
    await replace(join(folder, 'holdings_universe.json'), `${JSON.stringify(list)}\n`, write);
    const symbols = new Set(list.holdings.map((one) => one.yf_symbol)).size;
    return { symbols, currencies: list.currencies.length, leftOut };
  } catch {
    // The error of the database or the disk can hold a symbol or a path.
    throw new FilesError(`Error: files ${at}`);
  }
}
