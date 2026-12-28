import { isDeepStrictEqual } from 'node:util';
import { type Evening, readLine, type Statement } from '../data/statement.ts';
import type { Db } from './db.ts';

type BaseCounts = {
  accounts: number;
  transactions: number;
  lots: number;
  evenings: number;
  differed: number;
  incomplete: number;
};

export type Counts = BaseCounts & {
  soldLots: number;
  closedLots: number;
  addedAccounts: number;
  addedTransactions: number;
  addedLots: number;
  addedEvenings: number;
  incompleteAccounts: number;
  notComplete: number;
};

type Line = string | Uint8Array | Statement | Evening;
type Input = string | Iterable<Line> | AsyncIterable<Line>;

type Entry = { at: number; value: Statement | Evening };

type TransactionRow = {
  date: string | null;
  currency: string;
  kind: string;
  symbol: string | null;
  quantity: number | null;
  price: number | null;
  amount: number | null;
  fees: number | null;
  ratio: number | null;
  cost_per_share: number | null;
  cost_per_share_given: boolean | null;
  market_value: number | null;
  acquired: string | null;
  to_amount: number | null;
  to_currency: string | null;
};

type LotRow = {
  symbol: string;
  acquired: string | null;
  closed: string;
  quantity: number;
  cost: number | null;
  proceeds: number | null;
  currency: string;
};

type StoredStatement = {
  day: unknown;
  holdings_complete: boolean;
  lots_complete: boolean;
  holdings_day: unknown;
  lots_day: unknown;
};

function dayValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

function numberValue(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' ? value : Number(value);
}

function textValue(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function sourceOf(source: string): string {
  if (source === 'ibkr' || source === 'flex') return 'flex';
  if (source === 'sample' || source === 'file' || source === 'snaptrade') return source;
  throw new Error('source is invalid');
}

function safeLineError(at: number, error: unknown): Error {
  const message = error instanceof Error ? error.message : '';
  return new Error(message ? `Line ${at}: ${message}` : `Line ${at} is invalid`);
}

function safeDatabaseError(at: number, error: unknown): Error {
  const raw = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  const code = /^[0-9A-Z]{5}$/.test(raw) ? raw : 'unknown';
  return new Error(`Line ${at} failed (${code})`);
}

async function readEntries(input: Input): Promise<Entry[]> {
  const items: unknown[] = [];
  if (typeof input === 'string' || input instanceof Uint8Array) {
    items.push(input);
  } else if (Symbol.asyncIterator in input) {
    for await (const item of input as AsyncIterable<unknown>) items.push(item);
  } else {
    for (const item of input as Iterable<unknown>) items.push(item);
  }

  const entries: Entry[] = [];
  let at = 0;
  for (const item of items) {
    if (typeof item === 'string' || item instanceof Uint8Array) {
      const text = typeof item === 'string' ? item : Buffer.from(item).toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        at++;
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          throw new Error(`Line ${at} is not valid JSON`);
        }
        try {
          const read = readLine(value);
          if (read.type === 'statement') sourceOf(read.source);
          entries.push({ at, value: read });
        } catch (error) {
          throw safeLineError(at, error);
        }
      }
    } else {
      at++;
      try {
        const read = readLine(item);
        if (read.type === 'statement') sourceOf(read.source);
        entries.push({ at, value: read });
      } catch (error) {
        throw safeLineError(at, error);
      }
    }
  }
  return entries;
}

function transactionRow(transaction: Statement['transactions'][number]): TransactionRow {
  const row: TransactionRow = {
    date: transaction.date,
    currency: transaction.currency,
    kind: transaction.kind,
    symbol: null,
    quantity: null,
    price: null,
    amount: null,
    fees: null,
    ratio: null,
    cost_per_share: null,
    cost_per_share_given: null,
    market_value: null,
    acquired: null,
    to_amount: null,
    to_currency: null,
  };
  if ('symbol' in transaction && transaction.symbol !== undefined) row.symbol = transaction.symbol;
  if ('quantity' in transaction) row.quantity = transaction.quantity;
  if ('price' in transaction && transaction.price !== undefined) row.price = transaction.price;
  if ('amount' in transaction && transaction.amount !== undefined) row.amount = transaction.amount;
  if ('fees' in transaction && transaction.fees !== undefined) row.fees = transaction.fees;
  if ('ratio' in transaction) row.ratio = transaction.ratio;
  if (transaction.kind === 'transfer-in') {
    row.cost_per_share_given = transaction.costPerShare !== undefined;
    if (transaction.costPerShare !== undefined) row.cost_per_share = transaction.costPerShare;
    if (transaction.marketValue !== undefined) row.market_value = transaction.marketValue;
    if (transaction.acquired !== undefined) row.acquired = transaction.acquired;
  } else if (transaction.kind === 'transfer-out') {
    if (transaction.marketValue !== undefined) row.market_value = transaction.marketValue;
  } else if (transaction.kind === 'exchange') {
    row.to_amount = transaction.toAmount;
    row.to_currency = transaction.toCurrency;
  }
  return row;
}

function transactionFromDb(row: Record<string, unknown>): TransactionRow {
  return {
    date: dayValue(row.date),
    currency: String(row.currency),
    kind: String(row.kind),
    symbol: textValue(row.symbol),
    quantity: numberValue(row.quantity),
    price: numberValue(row.price),
    amount: numberValue(row.amount),
    fees: numberValue(row.fees),
    ratio: numberValue(row.ratio),
    cost_per_share: numberValue(row.cost_per_share),
    cost_per_share_given:
      row.cost_per_share_given === null || row.cost_per_share_given === undefined
        ? null
        : Boolean(row.cost_per_share_given),
    market_value: numberValue(row.market_value),
    acquired: dayValue(row.acquired),
    to_amount: numberValue(row.to_amount),
    to_currency: textValue(row.to_currency),
  };
}

function lotRow(lot: Statement['closedLots'][number]): LotRow {
  return {
    symbol: lot.symbol,
    acquired: lot.acquired,
    closed: lot.closed,
    quantity: lot.quantity,
    cost: lot.cost,
    proceeds: lot.proceeds,
    currency: lot.currency,
  };
}

function lotFromDb(row: Record<string, unknown>): LotRow {
  return {
    symbol: String(row.symbol),
    acquired: dayValue(row.acquired),
    closed: dayValue(row.closed) ?? '',
    quantity: numberValue(row.quantity) ?? 0,
    cost: numberValue(row.cost),
    proceeds: numberValue(row.proceeds),
    currency: String(row.currency),
  };
}

async function usedLotKeys(db: Db, accountId: string, extra: Iterable<string> = []): Promise<Set<string>> {
  const { rows } = await db.query<{ key: string }>('select key from lot where account = $1', [accountId]);
  const used = new Set(rows.map((row) => row.key));
  for (const key of extra) used.add(key);
  return used;
}

function freeLotKey(base: string, used: Set<string>): string {
  if (!used.has(base)) return base;
  let suffix = 1;
  while (used.has(`${base}:${suffix}`)) suffix++;
  return `${base}:${suffix}`;
}

async function takeStatement(db: Db, statement: Statement, counts: BaseCounts, touched: Set<string>): Promise<void> {
  const accountId = statement.account.id;
  if (!touched.has(accountId)) {
    touched.add(accountId);
    counts.accounts++;
  }

  const existingRows = await db.query<StoredStatement>(
    'select day, holdings_complete, lots_complete, holdings_day, lots_day from statement where account = $1',
    [accountId],
  );
  const existing = existingRows.rows[0];
  const existingDay = existing ? dayValue(existing.day) : null;
  const older = existingDay !== null && statement.day < existingDay;
  const hadCompleteHoldings = existing !== undefined && dayValue(existing.holdings_day) !== null;

  const accountRows = await db.query('select id from account where id = $1', [accountId]);
  if (accountRows.rows.length === 0) {
    await db.query('insert into account (id, portfolio, name, tax_type, source) values ($1, $2, $3, $4, $5)', [
      accountId,
      statement.account.portfolio,
      statement.account.name,
      statement.account.taxType,
      sourceOf(statement.source),
    ]);
  } else if (!older) {
    await db.query('update account set portfolio = $2, name = $3, tax_type = $4, source = $5 where id = $1', [
      accountId,
      statement.account.portfolio,
      statement.account.name,
      statement.account.taxType,
      sourceOf(statement.source),
    ]);
  }

  if (!older) {
    const holdingsComplete = statement.holdings.complete;
    const holdingsDay = statement.holdings.complete ? statement.day : existing ? dayValue(existing.holdings_day) : null;
    const lotsComplete = statement.openLots.complete;
    const lotsDay = statement.openLots.complete ? statement.day : existing ? dayValue(existing.lots_day) : null;
    const cash = statement.cash === null ? null : JSON.stringify(statement.cash);

    if (existing) {
      await db.query(
        `update statement
         set day = $2, cash = $3::jsonb, holdings_complete = $4, lots_complete = $5, holdings_day = $6, lots_day = $7
         where account = $1`,
        [accountId, statement.day, cash, holdingsComplete, lotsComplete, holdingsDay, lotsDay],
      );
    } else {
      await db.query(
        `insert into statement
         (account, day, cash, holdings_complete, lots_complete, holdings_day, lots_day)
         values ($1, $2, $3::jsonb, $4, $5, $6, $7)`,
        [accountId, statement.day, cash, holdingsComplete, lotsComplete, holdingsDay, lotsDay],
      );
    }

    if (statement.holdings.complete) {
      await db.query('delete from holding where account = $1', [accountId]);
      for (const holding of statement.holdings.rows) {
        await db.query(
          'insert into holding (account, symbol, quantity, cost, currency, value) values ($1, $2, $3, $4, $5, $6)',
          [accountId, holding.symbol, holding.quantity, holding.cost, holding.currency, holding.value],
        );
      }
    }

    if (statement.openLots.complete) {
      await db.query('delete from lot where account = $1 and closed is null', [accountId]);
      const used = await usedLotKeys(
        db,
        accountId,
        statement.closedLots.map((lot) => lot.key),
      );
      for (const [index, lot] of statement.openLots.rows.entries()) {
        const base = `open:${index}:${lot.symbol}:${lot.acquired ?? ''}`;
        const key = freeLotKey(base, used);
        used.add(key);
        await db.query(
          `insert into lot (account, key, symbol, acquired, closed, quantity, cost, proceeds, currency)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [accountId, key, lot.symbol, lot.acquired, null, lot.quantity, lot.cost, null, lot.currency],
        );
      }
    }
  }

  for (const transaction of statement.transactions) {
    const row = transactionRow(transaction);
    const existingTransaction = await db.query(
      `select date, currency, kind, symbol, quantity, price, amount, fees, ratio,
              cost_per_share, cost_per_share_given, market_value, acquired, to_amount, to_currency
       from "transaction" where account = $1 and key = $2`,
      [accountId, transaction.key],
    );
    const stored = existingTransaction.rows[0];
    if (stored) {
      if (!isDeepStrictEqual(transactionFromDb(stored), row)) counts.differed++;
    } else {
      const countedOn = hadCompleteHoldings ? null : transaction.date;
      await db.query(
        `insert into "transaction"
         (account, key, date, currency, kind, symbol, quantity, price, amount, fees, ratio,
          cost_per_share, cost_per_share_given, market_value, acquired, to_amount, to_currency, counted_on)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
        [
          accountId,
          transaction.key,
          row.date,
          row.currency,
          row.kind,
          row.symbol,
          row.quantity,
          row.price,
          row.amount,
          row.fees,
          row.ratio,
          row.cost_per_share,
          row.cost_per_share_given,
          row.market_value,
          row.acquired,
          row.to_amount,
          row.to_currency,
          countedOn,
        ],
      );
      counts.transactions++;
    }
  }

  for (const lot of statement.closedLots) {
    const row = lotRow(lot);
    const existingLot = await db.query(
      'select symbol, acquired, closed, quantity, cost, proceeds, currency from lot where account = $1 and key = $2',
      [accountId, lot.key],
    );
    let stored = existingLot.rows[0];
    if (stored && stored.closed === null) {
      const used = await usedLotKeys(db, accountId);
      const moved = freeLotKey(lot.key, used);
      await db.query('update lot set key = $3 where account = $1 and key = $2', [accountId, lot.key, moved]);
      stored = undefined;
    }
    if (stored) {
      if (!isDeepStrictEqual(lotFromDb(stored), row)) counts.differed++;
    } else {
      await db.query(
        `insert into lot (account, key, symbol, acquired, closed, quantity, cost, proceeds, currency)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [accountId, lot.key, row.symbol, row.acquired, row.closed, row.quantity, row.cost, row.proceeds, row.currency],
      );
      counts.lots++;
    }
  }
}

async function takeEvening(db: Db, evening: Evening, counts: BaseCounts): Promise<void> {
  const shares = evening.shares === null ? null : JSON.stringify(evening.shares);
  const inserted = await db.query<{ account: string }>(
    `insert into evening (account, day, value, cost, cash, shares, without_price, origin)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
     on conflict (account, day) do nothing
     returning account`,
    [evening.account, evening.day, evening.value, evening.cost, evening.cash, shares, null, 'brought'],
  );
  if (inserted.rows.length) counts.evenings++;
}

function withAliases(counts: BaseCounts): Counts {
  return Object.defineProperties(
    { ...counts },
    {
      soldLots: { value: counts.lots },
      closedLots: { value: counts.lots },
      addedAccounts: { value: counts.accounts },
      addedTransactions: { value: counts.transactions },
      addedLots: { value: counts.lots },
      addedEvenings: { value: counts.evenings },
      incompleteAccounts: { value: counts.incomplete },
      notComplete: { value: counts.incomplete },
    },
  ) as Counts;
}

export async function takeIn(db: Db, input?: Input, ...rest: unknown[]): Promise<Counts> {
  const combined = rest.length ? [input, ...rest] : input;
  if (combined === undefined) throw new Error('No input');
  const entries = await readEntries(combined as Input);
  if (entries.length === 0) throw new Error('No input');

  const counts = { accounts: 0, transactions: 0, lots: 0, evenings: 0, differed: 0, incomplete: 0 };
  const touched = new Set<string>();
  await db.query('begin');
  try {
    for (const entry of entries) {
      if (entry.value.type !== 'statement') continue;
      try {
        await takeStatement(db, entry.value, counts, touched);
      } catch (error) {
        throw safeDatabaseError(entry.at, error);
      }
    }
    for (const entry of entries) {
      if (entry.value.type !== 'evening') continue;
      try {
        await takeEvening(db, entry.value, counts);
      } catch (error) {
        throw safeDatabaseError(entry.at, error);
      }
    }
    for (const account of touched) {
      const { rows } = await db.query<{ holdings_complete: boolean; lots_complete: boolean }>(
        'select holdings_complete, lots_complete from statement where account = $1',
        [account],
      );
      const row = rows[0];
      if (row && (!row.holdings_complete || !row.lots_complete)) counts.incomplete++;
    }
    await db.query('commit');
  } catch (error) {
    await db.query('rollback').catch(() => {});
    if (error instanceof Error && error.message.startsWith('Line ')) throw error;
    throw new Error('Take-in failed');
  }
  return withAliases(counts);
}

export default takeIn;
