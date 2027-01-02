import { type AgainstBroker, againstBroker, totalAgainstBroker } from '../core/against-broker.ts';
import { lots } from '../core/lots.ts';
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

/** All that was compared of one account, on the day of the broker's list. Null if nothing was. */
type Compared = {
  account: string;
  day: string;
  rows: { kind: AgainstBroker['kind'] | 'total'; symbol: string; result: AgainstBroker['result'] }[] | null;
  /** More of these was sold or sent away than ever came in, so nobody can say whether the account still has some. */
  unsure: string[];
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
      compared.push({ account: account.id, day: '', rows: null, unsure: [] });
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
    compared.push({
      account: account.id,
      day: statement.day,
      rows: [...found, { kind: 'total', symbol: '', result }],
      unsure: lots(statement.transactions).incomplete.map(({ symbol }) => symbol),
    });
  }
  return { counts, compared };
}

/** Keeps each difference from the day it is first seen until it is gone. What is unknown now is neither new nor gone. */
async function remember(db: Db, compared: readonly Compared[]) {
  const counts = { new: 0, still: 0, gone: 0 };
  await db.query('begin');
  try {
    for (const { account, day, rows, unsure } of compared) {
      const { rows: open } = await db.query<{ kind: string; symbol: string }>(
        'select kind, symbol from difference where account = $1 and gone is null',
        [account],
      );
      for (const { kind, symbol } of open) {
        const now = rows?.find((one) => one.kind === kind && one.symbol === symbol);
        // A symbol that nobody has any more can't differ.
        const gone = rows !== null && (now ? now.result === 'same' : !unsure.includes(symbol));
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

/**
 * Compares the newest list of every account and keeps what differs. Nobody takes in a list from the first read to the
 * last write, and a stored list is never replaced by an older one. So two runs can't store their results in the wrong
 * order. `step` is told what comes next.
 */
export function compareWithBrokers(db: Db, market: string, step: (next: string) => void) {
  return holdAccountInput(db, async () => {
    step('reading the portfolios');
    const accounts = await everyAccount(db);
    step('reading the market');
    const { counts, compared } = await againstBrokers(accounts, market);
    step('keeping the differences');
    return { ...counts, differences: await remember(db, compared) };
  });
}
