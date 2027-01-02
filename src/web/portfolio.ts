import { randomUUID } from 'node:crypto';
import { sample } from '../data/sample.ts';
import { source } from '../data/source.ts';
import { type Db, open } from '../store/db.ts';
import { load } from '../store/portfolio.ts';

type Settings = Readonly<Record<string, string | undefined>>;
type Connect = (url: string) => Promise<Db & { end(): Promise<void> }>;

async function read(settings: Settings, connect: Connect) {
  const { METRON_DATABASE_URL: url, METRON_MARKET: market, METRON_PORTFOLIO: portfolio } = settings;
  if (!url || !market || !portfolio) throw new Error('Missing setting');
  const db = await connect(url);
  const stored = await load(db, portfolio).finally(() => db.end());
  return source(stored, { market, now: new Date().toISOString() });
}

/** What the pages show: the sample without a database, else the stored portfolio, or null if it can't be read. */
export async function current(settings: Settings, connect: Connect = (url) => open(url, 10_000)) {
  // Set but empty is a mistake in the settings, and must not show the sample as somebody's own.
  if (settings.METRON_DATABASE_URL === undefined) return { data: sample, isSample: true };
  const started = performance.now();
  const data = await read(settings, connect).catch(() => null);
  // The error is dropped, because it can hold the address of the database.
  const log = { step: 'read portfolio', run: randomUUID(), outcome: data ? 'ok' : 'failed' };
  console.log(JSON.stringify({ ...log, milliseconds: Math.round(performance.now() - started) }));
  return data && { data, isSample: false };
}
