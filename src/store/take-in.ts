import { fromStatement, reportedTradeKinds, reportedTradeSymbol } from '../core/broker-lots.ts';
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
type ReplacedTrade = { symbol: string; kind: string; date: string; currency: string; counted_on: string | null };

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

function inheritedDay(replaced: ReplacedTrade[], { kind, date, currency }: Transaction) {
  // Prefer the exact lot key, but a corrected currency can still inherit an unambiguous day.
  const sameDay = replaced.filter((row) => row.kind === kind && row.date === date);
  const sameCurrency = sameDay.find((row) => row.currency === currency);
  if (sameCurrency) return sameCurrency.counted_on;
  const days = new Set(sameDay.map((row) => row.counted_on));
  if (days.size > 1) throw new Error('Ambiguous counted day');
  return days.values().next().value ?? null;
}

async function takeTransactions(db: Db, statement: Statement, backdate: boolean, counts: Counts) {
  const id = statement.account.id;
  const reported = new Set<string>();
  for (const one of statement.transactions) {
    if (one.key.startsWith(lotPrefix)) throw new Error('Reserved transaction key');
    const symbol = reportedTradeSymbol(one);
    if (symbol !== undefined) reported.add(symbol);
  }
  // File and sample statements predate the broker completeness flag.
  const complete = statement.transactionsComplete ?? (statement.source === 'file' || statement.source === 'sample');
  const trades = statement.openLots.complete
    ? fromStatement(complete ? statement : { ...statement, transactions: [] }).trades
    : [];
  const derived = new Set(trades.map((trade) => trade.symbol));
  const symbols = complete ? derived : derived.union(reported);
  const stored = new Set<string>();
  const storedLots = new Set<string>();
  if (symbols.size) {
    const { rows } = await db.query<{ symbol: string; from_lot: boolean }>(
      `select distinct symbol, starts_with(key, $2) as from_lot from "transaction"
       where account = $1 and kind = any($3::text[]) and symbol = any($4::text[])`,
      [id, lotPrefix, reportedTradeKinds, [...symbols]],
    );
    for (const row of rows) {
      if (row.from_lot) storedLots.add(row.symbol);
      else stored.add(row.symbol);
    }
  }
  // A partial list may contain just one fill of a daily total. Keep the whole
  // lot history until the broker can replace it without counting both.
  const lotSymbols = storedLots.union(derived.difference(stored));
  const deferred = !complete && !reported.isDisjointFrom(lotSymbols);
  const replaced =
    complete && reported.size
      ? Map.groupBy(
          (
            await db.query<ReplacedTrade>(
              `delete from "transaction" where account = $1 and starts_with(key, $2)
               and symbol = any($3::text[]) and date <= $4
             returning symbol, kind, date, currency, counted_on`,
              [id, lotPrefix, [...reported], statement.day],
            )
          ).rows,
          (row) => row.symbol,
        )
      : new Map<string, ReplacedTrade[]>();
  for (const one of statement.transactions) {
    const symbol = reportedTradeSymbol(one);
    if (deferred && symbol !== undefined && lotSymbols.has(symbol)) continue;
    const previous = symbol === undefined ? undefined : replaced.get(symbol);
    const countedOn = previous ? inheritedDay(previous, one) : backdate ? one.date : null;
    const result = await addTransaction(db, one, one.key, countedOn);
    if (previous && result.differed) throw new Error('Conflicting replacement trade');
    counts.transactions += Number(result.added);
    counts.differed += Number(result.differed);
  }

  for (const trade of trades) {
    if (stored.has(trade.symbol)) continue;
    const key = lotPrefix + [trade.kind, trade.symbol, trade.currency, trade.date].map(encodeURIComponent).join(':');
    const [one] = readTransactions([trade]);
    if (!one) throw new Error('Missing lot trade');
    const result = await addTransaction(db, one, key, backdate ? one.date : null);
    counts.transactions += Number(result.added);
    counts.lotTrades += Number(result.added);
    counts.differed += Number(result.differed);
  }
  return deferred;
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
