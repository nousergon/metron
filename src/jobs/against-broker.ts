import { type AgainstBroker, againstBroker, totalAgainstBroker } from '../core/against-broker.ts';
import { canNameFile, history, rate } from '../data/market.ts';
import { index } from '../data/source.ts';
import type { Db } from '../store/db.ts';
import { load, type StoredAccount } from '../store/portfolio.ts';
import { holdAccountInput, lockAccountInput } from '../store/take-in.ts';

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

/** All that was compared of one account, on the day of the broker's list. Null if nothing was. */
type Compared = {
  account: string;
  day: string;
  rows: { kind: AgainstBroker['kind'] | 'total'; symbol: string; result: AgainstBroker['result'] }[] | null;
};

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
  const compared: Compared[] = [];
  for (const { account, statement } of accounts) {
    if (!statement?.holdings.complete) {
      counts.leftOut++;
      compared.push({ account: account.id, day: '', rows: null });
      continue;
    }
    counts.accounts++;
    const closes = new Map<string, { day: string; close: number; currency: string }>();
    for (const { symbol } of statement.holdings.rows) {
      const file = canNameFile(symbol) ? await history(market, symbol) : null;
      const row = file?.rows.find(({ day }) => day === statement.day);
      if (file && row) closes.set(symbol, { day: row.day, close: row.close, currency: file.currency });
    }
    const found = againstBroker(statement, Object.fromEntries(closes));
    for (const { kind, result } of found) {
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
    const result = totalAgainstBroker(statement, Object.fromEntries(rates));
    counts.totals[result]++;
    compared.push({ account: account.id, day: statement.day, rows: [...found, { kind: 'total', symbol: '', result }] });
  }
  return { counts, compared };
}

/** Keeps each difference from the day it is first seen until it is gone. What is unknown now is neither new nor gone. */
export async function remember(db: Db, compared: readonly Compared[]) {
  const counts = { new: 0, still: 0, gone: 0 };
  await db.query('begin');
  try {
    // One run after the other, and no account moves meanwhile.
    await lockAccountInput(db);
    for (const { account, day, rows: read } of compared) {
      const { rows: kept } = await db.query<{ kind: string; symbol: string; open: boolean; newest: string }>(
        `select kind, symbol, gone is null as open, coalesce(gone, last_seen) as newest from difference
         where account = $1`,
        [account],
      );
      const open = kept.filter((one) => one.open);
      // A slow run can come after one that had a later list.
      const rows = kept.some(({ newest }) => newest > day) ? null : read;
      for (const { kind, symbol } of open) {
        const now = rows?.find((one) => one.kind === kind && one.symbol === symbol);
        // A symbol that nobody has any more can't differ.
        const gone = rows !== null && (now === undefined || now.result === 'same');
        counts[gone ? 'gone' : 'still']++;
        if (!gone && now?.result !== 'different') continue;
        await db.query(
          `update difference set ${gone ? 'gone = $4' : 'last_seen = $4'}
           where account = $1 and kind = $2 and symbol = $3 and gone is null`,
          [account, kind, symbol, day],
        );
      }
      for (const { kind, symbol, result } of rows ?? []) {
        if (result !== 'different' || open.some((one) => one.kind === kind && one.symbol === symbol)) continue;
        counts.new++;
        // It may have been gone by an earlier answer of the same day.
        await db.query(
          `insert into difference (account, kind, symbol, first_seen, last_seen) values ($1, $2, $3, $4, $4)
           on conflict (account, kind, symbol, first_seen) do update set gone = null, last_seen = excluded.last_seen`,
          [account, kind, symbol, day],
        );
      }
    }
    await db.query('commit');
    return counts;
  } catch (error) {
    await db.query('rollback').catch(() => {});
    throw error;
  }
}
