import { chmod, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { heldSymbols } from '../core/held-symbols.ts';
import type { Db } from '../store/db.ts';
import { lockAccountInput } from '../store/take-in.ts';

/**
 * Another program never reads a half-written file: the new one takes the old one's place once it is complete.
 * Who may read it stays as it was, and at first that is only its owner.
 */
async function replace(path: string, text: string, write: typeof writeFile) {
  const next = `${path}.${process.pid}.new`;
  const mode = await stat(path).then(
    (old) => old.mode & 0o777,
    () => 0o600,
  );
  try {
    await write(next, text, { flush: true, mode: 0o600 });
    await chmod(next, mode);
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
    // No statement is taken in between the reading and the writing, so a slower run can't bring older holdings back.
    await db.query('begin isolation level read committed');
    await lockAccountInput(db);
    const { rows } = await db.query<{ symbol: string; quantity: number; currency: string }>(
      'select symbol, quantity, currency from holding',
    );
    const { list, leftOut } = heldSymbols(rows);
    at = 'no holdings';
    // An empty list would stop all prices. Bonds alone need none, but the rate of their currency.
    if (!list.holdings.length && !leftOut) throw new Error();
    at = 'writing holdings_universe.json';
    await replace(join(folder, 'holdings_universe.json'), `${JSON.stringify(list)}\n`, write);
    await db.query('commit');
    const symbols = new Set(list.holdings.map((one) => one.yf_symbol)).size;
    return { symbols, currencies: list.currencies.length, leftOut };
  } catch {
    await db.query('rollback').catch(() => {});
    // The error of the database or the disk can hold a symbol or a path.
    throw new FilesError(`Error: files ${at}`);
  }
}
