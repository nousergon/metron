import { type AgainstBroker, againstBroker } from '../core/against-broker.ts';
import { canNameFile, history } from '../data/market.ts';
import type { Db } from '../store/db.ts';
import { load } from '../store/portfolio.ts';
import { holdAccountInput } from '../store/take-in.ts';

type Closes = Parameters<typeof againstBroker>[1];

/**
 * Compares all accounts with what their brokers report, each with the closes of the day of its own holdings. No import
 * can move an account to another portfolio meanwhile, so each account counts once.
 */
export function countAgainstBroker(db: Db, market: string) {
  return holdAccountInput(db, () => compareAll(db, market));
}

async function compareAll(db: Db, market: string) {
  const { rows } = await db.query<{ portfolio: string }>('select distinct portfolio from account order by portfolio');
  if (!rows.length) throw new Error('No account');
  // Without the index it is no market folder, and every value would only be unknown.
  if (!(await history(market, 'SPY'))?.rows.length) throw new Error('No day of trading');
  const count = (all: readonly AgainstBroker[], kind: AgainstBroker['kind']) => {
    const counts = { same: 0, different: 0, unknown: 0 };
    for (const one of all) if (one.kind === kind) counts[one.result]++;
    return counts;
  };

  const compared: AgainstBroker[] = [];
  let accounts = 0;
  let leftOut = 0;
  for (const { portfolio } of rows) {
    for (const { statement } of await load(db, portfolio)) {
      if (!statement?.holdings.complete) {
        leftOut++;
        continue;
      }
      accounts++;
      const closes: [string, Closes[string]][] = [];
      for (const symbol of new Set(statement.holdings.rows.map((one) => one.symbol))) {
        const file = canNameFile(symbol) ? await history(market, symbol) : null;
        const row = file?.rows.find((one) => one.day === statement.day);
        if (file && row) closes.push([symbol, { day: row.day, close: row.close, currency: file.currency }]);
      }
      compared.push(...againstBroker(statement, Object.fromEntries(closes)));
    }
  }
  return { accounts, leftOut, shares: count(compared, 'shares'), values: count(compared, 'value') };
}
