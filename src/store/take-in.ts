import { type Evening, readLine, type Statement } from '../data/statement.ts';
import type { Db } from './db.ts';

type Counts = {
  accounts: number;
  transactions: number;
  lots: number;
  /** The transactions and sold lots that were stored under another key. */
  renamed: number;
  evenings: number;
  differed: number;
  incomplete: number;
};
type Current = { day: string; holdings_day: string | null; holdings_complete: boolean; lots_complete: boolean };

type History = Record<string, string | number | boolean | null | undefined>;

// Only the two callers below supply table and column names. Compare typed SQL values,
// excluding counted_on: the evening job can change it without changing the trade.
async function addOne(db: Db, table: Table, values: History) {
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

const tables = ['"transaction"', 'lot'] as const;
type Table = (typeof tables)[number];
type Histories = Record<Table, History[]>;

/**
 * A broker can give a stored row another key. A row is that one if it says the same and its key is gone: not in the
 * statement, and not in another one of the same input with something else to say. Of several that say the same, each
 * takes the key of another. The first key stays, because the order within a day comes from it.
 */
async function renameKeys(db: Db, table: Table, account: string, rows: History[], input: History[]) {
  const said = (row: string) => `to_jsonb(${row}) - array['key', 'first_key', 'counted_on']`;
  const { rows: renamed } = await db.query(
    `with incoming as (
        select key, ${said('one')} as said from jsonb_populate_recordset(null::${table}, $2) one
      ), other as (
        select key, ${said('one')} as said from jsonb_populate_recordset(null::${table}, $3) one
      ), own as (
        select key, ${said('one')} as said from ${table} one where account = $1
      ), fresh as (
        select key, said, row_number() over (partition by said order by key) as place from incoming
        where key not in (select key from own)
      ), gone as (
        select key, said, row_number() over (partition by said order by key) as place from own
        where key not in (select key from incoming)
          and not exists (select from other where other.key = own.key and other.said <> own.said)
      )
      update ${table} stored set key = fresh.key, first_key = coalesce(stored.first_key, stored.key)
      from gone join fresh using (said, place)
      where stored.account = $1 and stored.key = gone.key returning 1`,
    [account, JSON.stringify(rows), JSON.stringify(input)],
  );
  return renamed.length;
}

async function addHistory(db: Db, table: Table, account: string, rows: History[], input: History[], counts: Counts) {
  if (!rows.length) return 0;
  counts.renamed += await renameKeys(db, table, account, rows, input);
  let added = 0;
  for (const row of rows) {
    const result = await addOne(db, table, row);
    added += Number(result.added);
    counts.differed += Number(result.differed);
  }
  return added;
}

/** What a statement says of the past, in the columns of the tables. */
function historyOf({ account: { id: account }, transactions, closedLots }: Statement): Histories {
  return {
    '"transaction"': transactions.map((transaction) => {
      const { key, date, currency, kind } = transaction;
      return {
        account,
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
      };
    }),
    lot: closedLots.map(({ key, ...row }) => ({ account, key: `sold:${key}`, ...row })),
  };
}

/** `input` is the history of this account in all statements of the run. */
async function takeStatement(db: Db, statement: Statement, input: Histories, counts: Counts) {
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
  const history = historyOf(statement);
  const counted = (row: History) => ({ ...row, counted_on: current?.holdings_day == null ? row.date : null });
  const transactions = history['"transaction"'].map(counted);
  counts.transactions += await addHistory(db, '"transaction"', id, transactions, input['"transaction"'], counts);
  counts.lots += await addHistory(db, 'lot', id, history.lot, input.lot, counts);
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
  const statements: { line: number; row: Statement }[] = [];
  const evenings: { line: number; row: Evening }[] = [];
  const histories = new Map<string, Histories>();
  let at = 'starting transaction';
  try {
    await db.query('begin isolation level read committed');
    await lockAccountInput(db);
    for (const [index, text] of lines.entries()) {
      at = `line ${index + 1}`;
      const row = readLine(JSON.parse(text));
      if (row.type === 'evening') {
        evenings.push({ line: index + 1, row });
        continue;
      }
      statements.push({ line: index + 1, row });
      const own = histories.get(row.account.id) ?? { '"transaction"': [], lot: [] };
      histories.set(row.account.id, own);
      const more = historyOf(row);
      for (const table of tables) own[table].push(...more[table]);
    }
    for (const { line, row } of statements) {
      at = `line ${line}`;
      const { id } = row.account;
      accounts.set(id, await takeStatement(db, row, histories.get(id) ?? historyOf(row), counts));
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
