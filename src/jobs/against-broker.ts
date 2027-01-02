import { againstBroker, totalAgainstBroker } from '../core/against-broker.ts';
import { canNameFile, history, rate } from '../data/market.ts';
import { index } from '../data/source.ts';
import type { Db } from '../store/db.ts';
import { load, type StoredAccount } from '../store/portfolio.ts';
import { holdAccountInput } from '../store/take-in.ts';

/** The accounts of all portfolios. Nobody can move one to another portfolio meanwhile, so each is there once. */
export function everyAccount(db: Db): Promise<StoredAccount[]> {
  return holdAccountInput(db, async () => {
    const { rows } = await db.query<{ portfolio: string }>('select distinct portfolio from account order by portfolio');
    if (!rows.length) throw new Error('No account is stored');
    const all: StoredAccount[] = [];
    for (const { portfolio } of rows) all.push(...(await load(db, portfolio)));
    return all;
  });
}

/** How many shares, values, costs and totals are what the broker reports. Only counts leave, since the log keeps them. */
export async function againstBrokers(accounts: readonly StoredAccount[], market: string) {
  // A wrong folder would look like one without the prices of a few symbols.
  if (!(await history(market, index))) throw new Error('Missing prices of the index');
  const none = { same: 0, different: 0, unknown: 0 };
  const counts = {
    accounts: 0,
    leftOut: 0,
    shares: { ...none },
    values: { ...none },
    costs: { ...none },
    totals: { ...none },
  };
  for (const { statement } of accounts) {
    if (!statement?.holdings.complete) {
      counts.leftOut++;
      continue;
    }
    counts.accounts++;
    const closes = new Map<string, { day: string; close: number; currency: string }>();
    for (const { symbol } of statement.holdings.rows) {
      const file = canNameFile(symbol) ? await history(market, symbol) : null;
      const row = file?.rows.find(({ day }) => day === statement.day);
      if (file && row) closes.set(symbol, { day: row.day, close: row.close, currency: file.currency });
    }
    for (const { kind, result } of againstBroker(statement, Object.fromEntries(closes))) {
      const key = kind === 'shares' ? kind : (`${kind}s` as const);
      counts[key][result]++;
    }
    const rates = new Map<string, number>();
    const amounts = [
      ...statement.holdings.rows,
      ...(statement.cash ?? []),
      ...(statement.total ? [statement.total] : []),
    ];
    for (const currency of new Set(amounts.map((one) => one.currency))) {
      const file = currency === 'USD' || !canNameFile(currency) ? null : await rate(market, currency);
      const row = file?.rows.find(({ day }) => day === statement.day);
      if (row) rates.set(currency, row.close);
    }
    counts.totals[totalAgainstBroker(statement, Object.fromEntries(rates))]++;
  }
  return counts;
}
