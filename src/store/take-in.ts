import { fromStatement } from '../core/broker-lots.ts';
import { readTransactions, type Transaction } from '../core/transactions.ts';
import { type Evening, readLine, type Statement } from '../data/statement.ts';
import type { Db } from './db.ts';

type Counts = {
  accounts: number;
  transactions: number;
  lots: number;
  evenings: number;
  differed: number;
  incomplete: number;
  lotTrades: number;
};
type Current = { day: string; holdings_day: string | null; holdings_complete: boolean; lots_complete: boolean };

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

const lotPrefix = 'lot:';
const tradeKinds = ['buy', 'reinvest', 'sell', 'transfer-in'] as const;
type TradeKind = (typeof tradeKinds)[number];
type Trade = Extract<Transaction, { kind: TradeKind }>;
type StoredTrade = Pick<Trade, 'kind' | 'symbol' | 'currency' | 'date'> & { key: string; counted_on: string | null };

function isTrade<T extends Transaction>(one: T): one is T & Trade {
  return (tradeKinds as readonly Transaction['kind'][]).includes(one.kind);
}

function lotKey({ kind, symbol, currency, date }: Pick<Trade, 'kind' | 'symbol' | 'currency' | 'date'>) {
  return lotPrefix + [kind === 'reinvest' ? 'buy' : kind, symbol, currency, date].map(encodeURIComponent).join(':');
}

function addTransaction(db: Db, transaction: Transaction, key: string, countedOn: string | null) {
  const { account, date, currency, kind } = transaction;
  return addHistory(db, '"transaction"', {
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
    counted_on: countedOn,
  });
}

function inheritedDay(rows: StoredTrade[], { kind, date, currency }: Trade) {
  const matches = rows.filter((row) => row.kind === kind && row.date === date);
  const exact = matches.find((row) => row.currency === currency);
  if (exact) return exact.counted_on;
  const days = new Set(matches.map((row) => row.counted_on));
  if (days.size > 1) throw new Error('Ambiguous counted day');
  return days.values().next().value ?? null;
}

async function takeTransactions(db: Db, statement: Statement, backdate: boolean, counts: Counts) {
  const {
    account: { id },
    day,
    transactions,
  } = statement;
  if (transactions.some(({ key }) => key.startsWith(lotPrefix))) throw new Error('Reserved transaction key');
  const complete = statement.transactionsComplete ?? (statement.source === 'file' || statement.source === 'sample');
  const reported = new Set(transactions.filter(isTrade).map(({ symbol }) => symbol));
  const derived = statement.openLots.complete
    ? readTransactions(fromStatement({ ...statement, transactions: [] }).trades).filter(isTrade)
    : [];
  const symbols = new Set([...reported, ...derived.map(({ symbol }) => symbol)]);
  const stored = symbols.size
    ? (
        await db.query<StoredTrade>(
          `select key, kind, symbol, currency, date, counted_on from "transaction"
         where account = $1 and symbol = any($2::text[]) and kind = any($3::text[])`,
          [id, [...symbols], tradeKinds],
        )
      ).rows
    : [];
  // Keep one YYYY-MM-DD:symbol key per account and symbol, even when no lots arrived.
  // Older imports may also have recorded individual lot keys.
  const through = new Map<string, string>();
  const covered = new Set<string>();
  if (symbols.size) {
    const { rows } = await db.query<{ key: string }>('select key from replaced_lot_trade where account = $1', [id]);
    for (const { key } of rows) {
      if (key.startsWith(lotPrefix)) covered.add(key);
      else through.set(key.slice(11), key.slice(0, 10));
    }
  }
  if (complete) {
    for (const symbol of reported) {
      const previous = through.get(symbol);
      if (previous && previous >= day) continue;
      const key = `${day}:${symbol}`;
      if (previous) {
        await db.query('update replaced_lot_trade set key = $3 where account = $1 and key = $2', [
          id,
          `${previous}:${symbol}`,
          key,
        ]);
      } else {
        await db.query('insert into replaced_lot_trade (account, key) values ($1, $2)', [id, key]);
      }
      through.set(symbol, day);
    }
  }
  const provisional = stored.filter(({ key }) => key.startsWith(lotPrefix));
  for (const row of stored) {
    if (!row.key.startsWith(lotPrefix)) covered.add(lotKey(row));
  }
  const candidates = derived.filter((row) => row.date > (through.get(row.symbol) ?? '') && !covered.has(lotKey(row)));

  // Do not replace or double count a daily lot total with an incomplete list of fills.
  const deferred = complete ? new Set<string>() : new Set([...provisional, ...candidates].map(({ symbol }) => symbol));
  const replaced = Map.groupBy(
    complete ? provisional.filter(({ symbol, date }) => reported.has(symbol) && date <= day) : [],
    ({ symbol }) => symbol,
  );
  for (const transaction of transactions) {
    const trade = isTrade(transaction) ? transaction : undefined;
    if (trade && deferred.has(trade.symbol)) continue;
    const previous = trade && replaced.get(trade.symbol);
    const countedOn = trade && previous ? inheritedDay(previous, trade) : backdate ? transaction.date : null;
    const result = await addTransaction(db, transaction, transaction.key, countedOn);
    counts.transactions += Number(result.added);
    counts.differed += Number(result.differed);
  }

  for (const row of candidates) {
    const result = await addTransaction(db, row, lotKey(row), backdate ? row.date : null);
    counts.transactions += Number(result.added);
    counts.lotTrades += Number(result.added);
    counts.differed += Number(result.differed);
  }
  const replacedKeys = [...replaced.values()].flatMap((rows) => rows.map(({ key }) => key));
  if (replacedKeys.length) {
    await db.query('delete from "transaction" where account = $1 and key = any($2::text[])', [id, replacedKeys]);
  }
  return !reported.isDisjointFrom(deferred);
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
  const deferred = await takeTransactions(db, statement, current?.holdings_day == null, counts);
  for (const { key, ...row } of statement.closedLots) {
    const result = await addHistory(db, 'lot', { account: id, key: `sold:${key}`, ...row });
    counts.lots += Number(result.added);
    counts.differed += Number(result.differed);
  }
  return (
    deferred ||
    (older ? !current.holdings_complete || !current.lots_complete : !holdings.complete || !openLots.complete)
  );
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

/** Serialize writers before reading the account snapshots, including an absent first statement. */
export async function lockAccountInput(db: Db): Promise<void> {
  await db.query("select pg_advisory_xact_lock(hashtext('metron.take-in'))");
}

/** Takes one JSON-lines input on a connection dedicated to this run. */
export async function takeIn(db: Db, input: string): Promise<Counts> {
  if (!input) throw new TakeInError('Error: take-in empty input');
  const lines = input.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const counts = { accounts: 0, transactions: 0, lots: 0, evenings: 0, differed: 0, incomplete: 0, lotTrades: 0 };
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
