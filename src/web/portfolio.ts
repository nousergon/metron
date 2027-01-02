import { randomUUID } from 'node:crypto';
import { sample } from '../data/sample.ts';
import { PricesError, source } from '../data/source.ts';
import { type Db, open } from '../store/db.ts';
import { load } from '../store/portfolio.ts';

type Settings = Readonly<Record<string, string | undefined>>;
type Connect = (url: string) => Promise<Db & { end(): Promise<void> }>;

/** Its message can be logged: it names the setting, and never what the setting holds. */
class WrongSetting extends Error {}

/** Which fund moves like which other during the day, such as `ZQA=SPY,ZQB=QQQ`. Set but empty is a mistake here too. */
function readFollows(setting: string | undefined) {
  const follows: Record<string, string> = Object.create(null);
  const pairs =
    setting === undefined ? [] : setting.split(',').map((pair) => pair.split('=').map((name) => name.trim()));
  for (const [fund, followed, ...more] of pairs) {
    if (!fund || !followed || more.length || fund in follows) throw new WrongSetting('METRON_FOLLOWS');
    follows[fund] = followed;
  }
  // One that is followed has quotes of its own, so it follows none, and not itself.
  if (Object.values(follows).some((followed) => followed in follows)) throw new WrongSetting('METRON_FOLLOWS');
  return follows;
}

async function read(settings: Settings, portfolio: string | undefined, connect: Connect) {
  const { METRON_DATABASE_URL: url, METRON_MARKET: market } = settings;
  if (!url || !market || !portfolio) throw new Error('Missing setting');
  const follows = readFollows(settings.METRON_FOLLOWS);
  const db = await connect(url);
  const stored = await load(db, portfolio).finally(() => db.end());
  return { ...(await source(stored, { market, now: new Date().toISOString() })), follows };
}

/**
 * What the pages show: the sample without a database, else the stored portfolio that is wanted, or the first one if
 * the settings don't name it. Without `data` it can't be read, and `withoutPrices` says if that is for want of prices.
 */
export async function current(settings: Settings, wanted?: unknown, connect: Connect = (url) => open(url, 10_000)) {
  // Set but empty is a mistake in the settings, and must not show the sample as somebody's own.
  if (settings.METRON_DATABASE_URL === undefined) {
    return {
      data: { ...sample, follows: readFollows(undefined) },
      withoutPrices: false,
      isSample: true,
      portfolios: [],
      portfolio: undefined,
    };
  }
  const names = (settings.METRON_PORTFOLIO ?? '').split(',').map((name) => name.trim());
  const portfolios = [...new Set(names.filter(Boolean))];
  const portfolio = portfolios.find((name) => name === wanted) ?? portfolios[0];
  const started = performance.now();
  let setting: string | undefined;
  let withoutPrices = false;
  const data = await read(settings, portfolio, connect).catch((error) => {
    // Any other error is dropped, because it can hold the address of the database.
    if (error instanceof WrongSetting) setting = error.message;
    withoutPrices = error instanceof PricesError;
    return null;
  });
  const missing = withoutPrices ? 'prices of the index' : undefined;
  const log = { step: 'read portfolio', run: randomUUID(), outcome: data ? 'ok' : 'failed', setting, missing };
  console.log(JSON.stringify({ ...log, milliseconds: Math.round(performance.now() - started) }));
  return { data, withoutPrices, isSample: false, portfolios, portfolio };
}
