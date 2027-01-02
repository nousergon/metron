import { type Evening, readLine, type Statement } from '../data/statement.ts';
import type { Db } from './db.ts';

type Counts = {
  accounts: number;
  transactions: number;
  lots: number;
  /** The transactions and sold lots that came under a new key. */
  renamed: number;
  evenings: number;
  differed: number;
  incomplete: number;
};
type Current = { day: string; holdings_day: string | null; holdings_complete: boolean; lots_complete: boolean };

// Only the two callers below supply table and column names.
const days = { '"transaction"': 'date', lot: 'closed' };
type History = Record<string, string | number | boolean | null | undefined> & { account: string; key: string };

/** How a row of a statement is known to be a stored one, the surest first. */
const ways = {
  key: 'stored.key = incoming.key',
  other: 'incoming.key = any(stored.other_keys)',
  same: 'same',
};

/**
 * Adds the rows of a statement that aren't stored yet. What is stored never changes.
 *
 * A broker can give a stored row another key. So a new key whose row says the same as a stored one is that one, and the
 * key is kept beside it. Each stored row stands for one of a statement. All rows are looked up in one way before the
 * next, so neither their order nor a row that only looks alike takes a stored one from the row whose key it has.
 */
async function addHistory(db: Db, table: keyof typeof days, rows: readonly History[], counts: Counts): Promise<number> {
  const day = days[table];
  // Typed values are compared, without counted_on: the evening job can change it without changing the trade.
  const said = (row: string) => `to_jsonb(${row}) - array['key', 'other_keys', 'counted_on']`;
  // A key that the statement has twice: the first one is taken in, and the others are then compared with it.
  const first = [...new Map(rows.toReversed().map((one) => [one.key, one])).values()].reverse();
  const repeated = rows.filter((one) => !first.includes(one));
  const taken: string[] = [];
  let left: readonly History[] = first;
  for (const [way, condition] of Object.entries(ways)) {
    const unknown: History[] = [];
    for (const values of left) {
      const {
        rows: [stored],
      } = await db.query<{ key: string; same: boolean }>(
        `with incoming as (select * from jsonb_populate_record(null::${table}, $1))
         select stored.key, same
         from ${table} stored join incoming using (account)
           cross join lateral (select stored.${day} is not distinct from incoming.${day}
             and ${said('stored')} = ${said('incoming')} as same) compared
         where ${condition} and not stored.key = any($2)
         order by stored.key limit 1`,
        [JSON.stringify(values), taken],
      );
      if (!stored) {
        unknown.push(values);
        continue;
      }
      taken.push(stored.key);
      if (!stored.same) counts.differed += 1;
      if (way !== 'same') continue;
      // A key stays with the first row that it was given to, so the same input again changes nothing.
      const { rows } = await db.query(
        `update ${table} set other_keys = other_keys || $3::text where account = $1 and key = $2
           and not exists (select from ${table} where account = $1 and $3 = any(other_keys)) returning 1`,
        [values.account, stored.key, values.key],
      );
      counts.renamed += rows.length;
    }
    left = unknown;
  }
  for (const values of left) {
    const columns = Object.keys(values).join(', ');
    await db.query(
      `insert into ${table} (${columns}) select ${columns} from jsonb_populate_record(null::${table}, $1)`,
      [JSON.stringify(values)],
    );
  }
  return left.length + (repeated.length ? await addHistory(db, table, repeated, counts) : 0);
}

async function takeStatement(db: Db, statement: Statement, counts: Counts) {
  const { account, day, cash, holdings, openLots } = statement;
  const id = account.id;
  const {
    rows: [current],
  } = await db.query<Current>(
    'select day, holdings_day, holdings_complete, lots_complete from statement where account = $1',
    [id],
  );
  const older = current !== undefined && day < current.day;
  // Even an older input must pass the account constraints. Flex drafts call their source ibkr.
  await db.query(
    `insert into account (id, portfolio, name, tax_type, source) values ($1, $2, $3, $4, $5)
     on conflict (id) do update set portfolio = excluded.portfolio, name = excluded.name,
       tax_type = excluded.tax_type, source = excluded.source where not $6`,
    [
      id,
      account.portfolio,
      account.name,
      account.taxType,
      statement.source === 'ibkr' ? 'flex' : statement.source,
      older,
    ],
  );
  if (!older) {
    await db.query(
      `insert into statement (account, day, cash, holdings_complete, lots_complete, holdings_day, lots_day)
       values ($1, $2::date, $3, $4, $5, case when $4 then $2::date end, case when $5 then $2::date end)
       on conflict (account) do update set day = excluded.day, cash = excluded.cash,
         received_at = case when statement.day < excluded.day then now() else statement.received_at end,
         holdings_complete = excluded.holdings_complete, lots_complete = excluded.lots_complete,
         holdings_day = coalesce(excluded.holdings_day, statement.holdings_day),
         lots_day = coalesce(excluded.lots_day, statement.lots_day)`,
      [id, day, cash === null ? null : JSON.stringify(cash), holdings.complete, openLots.complete],
    );
    if (holdings.complete) {
      await db.query('delete from holding where account = $1', [id]);
      for (const row of holdings.rows) {
        await db.query(
          'insert into holding (account, symbol, quantity, cost, currency, value) values ($1, $2, $3, $4, $5, $6)',
          [id, row.symbol, row.quantity, row.cost, row.currency, row.value],
        );
      }
    }
    if (openLots.complete) {
      await db.query('delete from lot where account = $1 and closed is null', [id]);
      for (const [index, row] of openLots.rows.entries()) {
        await db.query(
          'insert into lot (account, key, symbol, acquired, quantity, cost, currency) values ($1, $2, $3, $4, $5, $6, $7)',
          [id, `open:${index}`, row.symbol, row.acquired, row.quantity, row.cost, row.currency],
        );
      }
    }
  }
  const transactions = statement.transactions.map((transaction) => {
    const { key, date, currency, kind } = transaction;
    return {
      account: id,
      key,
      date,
      currency,
      kind,
      symbol: 'symbol' in transaction ? transaction.symbol : undefined,
      quantity: 'quantity' in transaction ? transaction.quantity : undefined,
      price: 'price' in transaction ? transaction.price : undefined,
      amount: 'amount' in transaction ? transaction.amount : undefined,
      fees: 'fees' in transaction ? transaction.fees : undefined,
      ratio: 'ratio' in transaction ? transaction.ratio : undefined,
      cost_per_share: kind === 'transfer-in' ? transaction.costPerShare : undefined,
      cost_per_share_explicit_null: kind === 'transfer-in' && transaction.costPerShare === null,
      market_value: 'marketValue' in transaction ? transaction.marketValue : undefined,
      acquired: kind === 'transfer-in' ? transaction.acquired : undefined,
      to_amount: kind === 'exchange' ? transaction.toAmount : undefined,
      to_currency: kind === 'exchange' ? transaction.toCurrency : undefined,
      counted_on: current?.holdings_day == null ? date : null,
    };
  });
  counts.transactions += await addHistory(db, '"transaction"', transactions, counts);
  const closed = statement.closedLots.map(({ key, ...row }) => ({ account: id, key: `sold:${key}`, ...row }));
  counts.lots += await addHistory(db, 'lot', closed, counts);
  return older ? !current.holdings_complete || !current.lots_complete : !holdings.complete || !openLots.complete;
}

async function takeEvening(db: Db, row: Evening) {
  const { rows } = await db.query(
    `insert into evening (account, day, value, cost, cash, shares, origin) values ($1, $2, $3, $4, $5, $6, 'brought')
     on conflict (account, day) do nothing returning 1`,
    [row.account, row.day, row.value, row.cost, row.cash, row.shares === null ? null : JSON.stringify(row.shares)],
  );
  return rows.length;
}

export class TakeInError extends Error {}

const lock = "hashtext('metron.take-in')";

/** Serialize writers before reading the account snapshots, including an absent first statement. */
export async function lockAccountInput(db: Db): Promise<void> {
  await db.query(`select pg_advisory_xact_lock(${lock})`);
}

/** Keep other writers out while `work` runs transactions of its own. This connection can take the lock again. */
export async function holdAccountInput<Result>(db: Db, work: () => Promise<Result>): Promise<Result> {
  await db.query(`select pg_advisory_lock(${lock})`);
  try {
    return await work();
  } finally {
    // The end of the connection releases it too.
    await db.query(`select pg_advisory_unlock(${lock})`).catch(() => {});
  }
}

/** Takes one JSON-lines input on a connection dedicated to this run. */
export async function takeIn(db: Db, input: string): Promise<Counts> {
  if (!input) throw new TakeInError('Error: take-in empty input');
  const lines = input.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const counts = { accounts: 0, transactions: 0, lots: 0, renamed: 0, evenings: 0, differed: 0, incomplete: 0 };
  const accounts = new Map<string, boolean>();
  const evenings: { line: number; row: Evening }[] = [];
  let at = 'starting transaction';
  try {
    await db.query('begin isolation level read committed');
    await lockAccountInput(db);
    for (const [index, text] of lines.entries()) {
      at = `line ${index + 1}`;
      const row = readLine(JSON.parse(text));
      if (row.type === 'statement') accounts.set(row.account.id, await takeStatement(db, row, counts));
      else evenings.push({ line: index + 1, row });
    }
    // An evening can precede the statement that introduces its account in the same input.
    for (const { line, row } of evenings) {
      at = `line ${line}`;
      counts.evenings += await takeEvening(db, row);
    }
    counts.accounts = accounts.size;
    for (const incomplete of accounts.values()) counts.incomplete += Number(incomplete);
    at = 'committing transaction';
    await db.query('commit');
    return counts;
  } catch (error) {
    await db.query('rollback').catch(() => {});
    throw new TakeInError(`${error instanceof SyntaxError ? 'SyntaxError' : 'Error'}: take-in ${at}`);
  }
}
