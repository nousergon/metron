import { type Evening, readLine, type Statement } from '../data/statement.ts';
import type { Db } from './db.ts';

type Counts = {
  accounts: number;
  transactions: number;
  lots: number;
  evenings: number;
  differed: number;
  incomplete: number;
};
type Current = {
  day: string;
  holdings_day: string | null;
  holdings_complete: boolean;
  lots_complete: boolean;
  has_cash: boolean;
};

// Only the two callers below supply table and column names. Compare typed SQL values,
// excluding counted_on: the evening job can change it without changing the trade.
async function addHistory(
  db: Db,
  table: '"transaction"' | 'lot',
  values: Record<string, string | number | boolean | null | undefined>,
) {
  const columns = Object.keys(values);
  const compared = columns.filter((name) => name !== 'counted_on');
  const { rows } = await db.query<{ added: boolean; differed: boolean }>(
    `with incoming as (select * from jsonb_populate_record(null::${table}, $1)),
      added as (
        insert into ${table} (${columns.join(', ')}) select ${columns.join(', ')} from incoming
        on conflict (account, key) do nothing returning 1
      )
      select exists (select from added) as added, exists (
        select from ${table} stored join incoming using (account, key)
        where (${compared.map((name) => `stored.${name}`).join(', ')})
          is distinct from (${compared.map((name) => `incoming.${name}`).join(', ')})
      ) as differed`,
    [JSON.stringify(values)],
  );
  const [result] = rows;
  if (!result) throw new Error('Missing history comparison');
  return result;
}

async function takeStatement(db: Db, statement: Statement, counts: Counts) {
  const { account, day, cash, holdings, openLots } = statement;
  const id = account.id;
  const {
    rows: [current],
  } = await db.query<Current>(
    `select day, holdings_day, holdings_complete, lots_complete, cash is not null as has_cash
     from statement where account = $1`,
    [id],
  );
  const older = current !== undefined && day < current.day;
  // A later statement of the same day that lacks a part replaces none: holdings of one hour and cash of another would
  // not add up.
  const lacks =
    current?.day === day &&
    ((current.holdings_complete && !holdings.complete) ||
      (current.lots_complete && !openLots.complete) ||
      (current.has_cash && cash === null));
  const keeps = older || lacks;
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
  if (!keeps) {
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
  for (const transaction of statement.transactions) {
    const { key, date, currency, kind } = transaction;
    const result = await addHistory(db, '"transaction"', {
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
    });
    counts.transactions += Number(result.added);
    counts.differed += Number(result.differed);
  }
  for (const { key, ...row } of statement.closedLots) {
    const result = await addHistory(db, 'lot', { account: id, key: `sold:${key}`, ...row });
    counts.lots += Number(result.added);
    counts.differed += Number(result.differed);
  }
  return keeps ? !current.holdings_complete || !current.lots_complete : !holdings.complete || !openLots.complete;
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

const lock = (name: 'take-in' | 'sync') => `hashtext('metron.${name}')`;

/** Serialize writers before reading the account snapshots, including an absent first statement. */
export async function lockAccountInput(db: Db): Promise<void> {
  await db.query(`select pg_advisory_xact_lock(${lock('take-in')})`);
}

/** Keep other writers, or other runs of the sync, out while `work` runs. This connection can take the lock again. */
export async function hold<Result>(db: Db, name: 'take-in' | 'sync', work: () => Promise<Result>): Promise<Result> {
  const key = lock(name);
  await db.query(`select pg_advisory_lock(${key})`);
  try {
    return await work();
  } finally {
    // The end of the connection releases it too.
    await db.query(`select pg_advisory_unlock(${key})`).catch(() => {});
  }
}

/** Takes one JSON-lines input on a connection dedicated to this run. */
export async function takeIn(db: Db, input: string): Promise<Counts> {
  if (!input) throw new TakeInError('Error: take-in empty input');
  const lines = input.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const counts = { accounts: 0, transactions: 0, lots: 0, evenings: 0, differed: 0, incomplete: 0 };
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
