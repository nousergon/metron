import { randomUUID } from 'node:crypto';
import { sample } from '../data/sample.ts';
import { source } from '../data/source.ts';
import { type Db, open } from '../store/db.ts';
import { load } from '../store/portfolio.ts';

type Settings = Readonly<Record<string, string | undefined>>;
type Connect = (url: string) => Promise<Db & { end(): Promise<void> }>;

async function read(settings: Settings, portfolio: string | undefined, connect: Connect) {
  const { METRON_DATABASE_URL: url, METRON_MARKET: market } = settings;
  if (!url || !market || !portfolio) throw new Error('Missing setting');
  const follows = new Map<string, string>();
  for (const one of settings.METRON_FOLLOWS?.split(',') ?? []) {
    const [symbol, like, ...rest] = one.split('=').map((name) => name.trim());
    if (!symbol || !like || rest.length || symbol === like || follows.has(symbol)) throw new Error('Invalid setting');
    follows.set(symbol, like);
  }
  const db = await connect(url);
  const stored = await load(db, portfolio).finally(() => db.end());
  return source(stored, { market, now: new Date().toISOString(), follows: Object.fromEntries(follows) });
}

/**
 * What the pages show: the sample without a database, else the stored portfolio that is wanted, or the first one if
 * the settings don't name it. Without `data` it can't be read.
 */
export async function current(settings: Settings, wanted?: unknown, connect: Connect = (url) => open(url, 10_000)) {
  // Set but empty is a mistake in the settings, and must not show the sample as somebody's own.
  if (settings.METRON_DATABASE_URL === undefined) {
    return { data: sample, isSample: true, portfolios: [], portfolio: undefined };
  }
  const names = (settings.METRON_PORTFOLIO ?? '').split(',').map((name) => name.trim());
  const portfolios = [...new Set(names.filter(Boolean))];
  const portfolio = portfolios.find((name) => name === wanted) ?? portfolios[0];
  const started = performance.now();
  const data = await read(settings, portfolio, connect).catch(() => null);
  // The error is dropped, because it can hold the address of the database.
  const log = { step: 'read portfolio', run: randomUUID(), outcome: data ? 'ok' : 'failed' };
  console.log(JSON.stringify({ ...log, milliseconds: Math.round(performance.now() - started) }));
  return { data, isSample: false, portfolios, portfolio };
}
