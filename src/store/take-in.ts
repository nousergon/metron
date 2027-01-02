import { type Cost, type Evening, readLine, type Statement } from '../data/statement.ts';
import type { Db } from './db.ts';
import { replaceHistory } from './history.ts';

type Counts = {
  accounts: number;
  transactions: number;
  lots: number;
  evenings: number;
  costs: number;
  differed: number;
  incomplete: number;
};
type Current = {
  day: string;
  holdings_complete: boolean;
  lots_complete: boolean;
  has_cash: boolean;
};

async function takeStatement(db: Db, statement: Statement, counts: Counts) {
  const { account, day, cash, holdings, openLots } = statement;
  const id = account.id;
  const {
    rows: [current],
  } = await db.query<Current>(
    `select day, holdings_complete, lots_complete, cash is not null as has_cash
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
  const { transactions, lots, differed } = await replaceHistory(db, statement, older);
  counts.transactions += transactions;
  counts.lots += lots;
  counts.differed += differed;
}

async function takeEvening(db: Db, row: Evening) {
  const { rows } = await db.query(
    `insert into evening (account, day, value, cost, cash, shares, origin) values ($1, $2, $3, $4, $5, $6, 'brought')
     on conflict (account, day) do nothing returning 1`,
    [row.account, row.day, row.value, row.cost, row.cash, row.shares === null ? null : JSON.stringify(row.shares)],
  );
  return rows.length;
}

async function takeCost(db: Db, { account, symbol, date, acquired, costPerShare }: Cost) {
  const { rows } = await db.query(
    `insert into entered_cost (account, symbol, date, acquired, cost_per_share) values ($1, $2, $3, $4, $5)
     on conflict (account, symbol, date) do update
       set acquired = excluded.acquired, cost_per_share = excluded.cost_per_share
       where (entered_cost.acquired, entered_cost.cost_per_share)
         is distinct from (excluded.acquired, excluded.cost_per_share)
     returning 1`,
    [account, symbol, date, acquired, costPerShare],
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
  const counts = { accounts: 0, transactions: 0, lots: 0, evenings: 0, costs: 0, differed: 0, incomplete: 0 };
  const accounts = new Set<string>();
  const evenings: { line: number; row: Evening }[] = [];
  const costs = new Map<string, { line: number; row: Cost }>();
  let at = 'starting transaction';
  try {
    await db.query('begin isolation level read committed');
    await lockAccountInput(db);
    for (const [index, text] of lines.entries()) {
      at = `line ${index + 1}`;
      const row = readLine(JSON.parse(text));
      if (row.type === 'statement') {
        await takeStatement(db, row, counts);
        accounts.add(row.account.id);
      } else if (row.type === 'evening') evenings.push({ line: index + 1, row });
      // The last line for a transfer counts, so that one row is never changed twice.
      else costs.set(JSON.stringify([row.account, row.symbol, row.date]), { line: index + 1, row });
    }
    // An evening or a cost can precede the statement that introduces its account in the same input.
    for (const { line, row } of evenings) {
      at = `line ${line}`;
      counts.evenings += await takeEvening(db, row);
    }
    for (const { line, row } of costs.values()) {
      at = `line ${line}`;
      counts.costs += await takeCost(db, row);
    }
    counts.accounts = accounts.size;
    at = 'counting';
    const { rows } = await db.query(
      `select 1 from statement
       where account = any($1) and not (holdings_complete and lots_complete and cash is not null)`,
      [[...accounts]],
    );
    counts.incomplete = rows.length;
    at = 'committing transaction';
    await db.query('commit');
    return counts;
  } catch (error) {
    await db.query('rollback').catch(() => {});
    throw new TakeInError(`${error instanceof SyntaxError ? 'SyntaxError' : 'Error'}: take-in ${at}`);
  }
}
