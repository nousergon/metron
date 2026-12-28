import { setTimeout as sleep } from 'node:timers/promises';
import type { Account, AccountPosition, Activity, Balance } from 'snaptrade-typescript-sdk';
import { readTransactions } from '../core/transactions.ts';
import { readLine, type Statement } from '../data/statement.ts';

type Details = Pick<Account, 'raw_type' | 'sync_status'>;
type Entry = Partial<Activity> & Pick<Activity, 'type' | 'date'>;
type Failure = { step: string; status: number | null };
type Answers = {
  details: Details;
  positions: AccountPosition[];
  balances: Balance[];
  transactions: Entry[];
  now: number;
};
type Failed = { error: Failure; lastSync: string | null };
type Result = Statement & { transactionsComplete: boolean; skipped: Record<string, number>; error?: Failure };

// Let 429 through so the SDK's fixed retries cannot bypass the account's wait budget.
const options = { validateStatus: (status: number) => status === 429 || (status >= 200 && status < 300) };
type Response<T> = Promise<{ data: T; status?: number; headers?: Record<string, unknown> }>;
type Client<Request> = {
  accountInformation: {
    getUserAccountDetails(request: Request, config: typeof options): Response<Details>;
    getAllAccountPositions(request: Request, config: typeof options): Response<{ results: AccountPosition[] }>;
    getUserAccountBalance(request: Request, config: typeof options): Response<Balance[]>;
    getAccountTransactions(
      request: Request & { offset: number; limit: number },
      config: typeof options,
    ): Response<{
      data: Entry[];
      pagination: { total?: number };
    }>;
  };
};

function retryAfter(headers: Record<string, unknown> | undefined) {
  const value = headers?.['retry-after'] ?? headers?.['Retry-After'];
  const ms = Number(value) * 1000;
  if (Number.isFinite(ms)) return Math.max(1000, ms);
  const until = typeof value === 'string' ? Date.parse(value) - Date.now() : NaN;
  return until > 0 ? until : 1000;
}

/** Fetch one account with the caller's signed SDK client. */
export async function fetchAccount<Request extends { accountId: string }>(
  client: Client<Request>,
  request: Request,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<Answers | Failed> {
  const api = client.accountInformation;
  let remaining = 120_000;
  let step = '';
  let status: number | null = null;
  async function ask<T>(name: keyof typeof api, call: () => Response<T>): Promise<T> {
    step = name;
    for (;;) {
      status = null;
      const response = await call();
      if (response.status !== 429) return response.data;
      status = 429;
      const delay = retryAfter(response.headers);
      if (delay > remaining) throw new Error('Rate limited');
      remaining -= delay;
      await wait(delay);
    }
  }

  let lastSync: string | null = null;
  try {
    const details = await ask('getUserAccountDetails', () => api.getUserAccountDetails(request, options));
    lastSync = details.sync_status?.holdings?.last_successful_sync ?? null;
    const positions = await ask('getAllAccountPositions', () => api.getAllAccountPositions(request, options));
    const balances = await ask('getUserAccountBalance', () => api.getUserAccountBalance(request, options));
    const transactions: Entry[] = [];
    for (;;) {
      const page = await ask('getAccountTransactions', () =>
        api.getAccountTransactions({ ...request, offset: transactions.length, limit: 1000 }, options),
      );
      transactions.push(...page.data);
      const total = page.pagination.total;
      if (!page.data.length && total !== undefined && transactions.length < total) throw new Error('Missing page');
      if (!page.data.length || transactions.length >= (total ?? Infinity)) break;
    }
    return { details, positions: positions.results, balances, transactions, now: Date.now() };
  } catch (error) {
    if (error instanceof Object && 'status' in error && typeof error.status === 'number') status = error.status;
    return { error: { step, status }, lastSync };
  }
}

function taxType(raw: string | null | undefined) {
  const type = typeof raw === 'string' ? raw.toUpperCase().replaceAll('_', ' ') : '';
  if (/\b(ROTH|TFSA|TAX[- ]?FREE)\b/.test(type)) return 'free';
  if (/\b(IRA|401K|401\(K\)|RRSP|DEFERRED)/.test(type)) return 'deferred';
  if (/\b(TAXABLE|INDIVIDUAL|JOINT|CASH|MARGIN|BROKERAGE)\b/.test(type)) return 'taxable';
  return null;
}

function positions({ positions, balances }: Answers) {
  const cash = new Map<string, number>();
  let known = true;
  for (const { currency, cash: amount } of balances) {
    if (!currency?.code || amount == null) known = false;
    else cash.set(currency.code, (cash.get(currency.code) ?? 0) + amount);
  }
  const rows = positions.map((one) => {
    const { currency, instrument, units, cost_basis, price } = one;
    if (!currency || !units?.trim()) throw new Error('Incomplete position');
    const quantity = Number(units);
    const cost = cost_basis?.trim() ? quantity * Number(cost_basis) : null;
    const value = price?.trim() ? quantity * Number(price) : null;
    if (one.cash_equivalent) {
      const amount = cash.get(currency);
      if (value === null || amount === undefined) known = false;
      else cash.set(currency, amount - value);
    }
    return { symbol: instrument.symbol, currency, quantity, cost, value };
  });
  return { rows, cash: known ? Array.from(cash, ([currency, amount]) => ({ currency, amount })) : null };
}

function transaction(one: Entry) {
  if (one.instrument?.kind?.includes('option')) return null;
  const key = one.external_reference_id || one.id || one.transaction_id;
  const symbol = one.instrument?.symbol;
  const currency = one.priced_in?.code ?? one.instrument?.currency;
  const base = { key, date: one.date?.slice(0, 10), currency, symbol };
  const signed = Number(one.amount);
  const amount = Math.abs(signed);
  const units = Number(one.units);
  const quantity = Math.abs(units);
  switch (one.type) {
    case 'BUY':
    case 'SELL':
    case 'REI':
      return {
        ...base,
        kind: one.type === 'REI' ? 'reinvest' : one.type.toLowerCase(),
        quantity,
        amount: amount || undefined,
        price: one.price == null ? undefined : Number(one.price),
        fees: Math.abs(Number(one.fee)) || undefined,
      };
    case 'DIVIDEND':
    case 'SUBSTITUTE_DIVIDEND':
    case 'CAPITAL_GAINS_LONG':
    case 'CAPITAL_GAINS_SHORT':
      // A reversal has no kind of ours: as a dividend it would add the income a second time.
      return signed < 0 ? null : { ...base, kind: 'dividend', amount };
    case 'INTEREST':
    case 'FEE':
    case 'TAX':
      return { ...base, kind: signed > 0 ? 'interest' : 'fee', amount };
    case 'CONTRIBUTION':
    case 'WITHDRAWAL':
      return { ...base, kind: one.type === 'CONTRIBUTION' ? 'deposit' : 'withdrawal', amount };
    case 'TRANSFER':
    case 'EXTERNAL_ASSET_TRANSFER_IN':
    case 'EXTERNAL_ASSET_TRANSFER_OUT':
      if (!symbol)
        return one.type === 'TRANSFER' ? { ...base, kind: signed > 0 ? 'deposit' : 'withdrawal', amount } : null;
      return { ...base, kind: units > 0 ? 'transfer-in' : 'transfer-out', quantity, marketValue: amount || undefined };
    default:
      return null;
  }
}

function readable(row: NonNullable<ReturnType<typeof transaction>>, account: string) {
  if (!row.key) return false;
  try {
    readTransactions([{ ...row, account }]);
    return true;
  } catch {
    return false;
  }
}

/** Gives rows that share a key, such as a dividend and its reinvestment, each their own. */
function ownKeys<T extends { key: string; kind: string }>(rows: T[]): T[] {
  const sharing = new Map<string, number>();
  for (const { key } of rows) sharing.set(key, (sharing.get(key) ?? 0) + 1);
  const used = new Map<string, number>();
  // Count from the oldest, so that a newer row doesn't move the keys of those before it.
  return rows
    .toReversed()
    .map((row) => {
      if (sharing.get(row.key) === 1) return row;
      const key = `${row.key}:${row.kind}`;
      const count = (used.get(key) ?? 0) + 1;
      used.set(key, count);
      return { ...row, key: count === 1 ? key : `${key}:${count}` };
    })
    .toReversed();
}

export function readAccount(answers: Answers | Failed, account: Omit<Statement['account'], 'taxType'>): Result {
  const details = 'details' in answers ? answers.details : undefined;
  const sync = details?.sync_status;
  const last = Date.parse(('error' in answers ? answers.lastSync : sync?.holdings?.last_successful_sync) ?? '');
  // A statement requires a day even when the broker has never synced.
  const day = new Date(Number.isFinite(last) ? last : 0).toISOString().slice(0, 10);
  const empty: Result = {
    type: 'statement',
    source: 'snaptrade',
    day,
    account: {
      id: account.id,
      name: account.name,
      portfolio: account.portfolio,
      taxType: taxType(details?.raw_type),
    },
    holdings: { complete: false, rows: [] },
    cash: null,
    transactions: [],
    transactionsComplete: false,
    skipped: {},
    openLots: { complete: false, rows: [] },
    closedLots: [],
  };
  if ('error' in answers) return { ...empty, error: answers.error };
  try {
    const { rows, cash } = positions(answers);
    const age = answers.now - last;
    const complete =
      sync?.holdings?.initial_sync_completed === true &&
      !sync.holdings.holdings_unavailable &&
      age >= 0 &&
      age <= 3 * 86_400_000;
    const skipped = new Map<string, number>();
    const seen = new Set<string>();
    const read = [];
    for (const one of answers.transactions) {
      const row = transaction(one);
      if (!row || !readable(row, account.id)) {
        skipped.set(one.type, (skipped.get(one.type) ?? 0) + 1);
        continue;
      }
      // Pages can overlap: only a row repeated whole, with their id, is the same one.
      if (one.id) {
        const whole = JSON.stringify(one);
        if (seen.has(whole)) continue;
        seen.add(whole);
      }
      read.push(row as typeof row & { key: string });
    }
    const transactions = ownKeys(read);
    const statement = readLine({ ...empty, holdings: { complete, rows }, cash, transactions });
    if (statement.type !== 'statement') throw new Error('Invalid statement');
    return {
      ...statement,
      transactionsComplete: sync?.transactions?.initial_sync_completed === true && !skipped.size,
      skipped: Object.fromEntries(skipped),
    };
  } catch {
    return { ...empty, error: { step: 'readAccount', status: null } };
  }
}
