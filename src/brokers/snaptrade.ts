import { setTimeout as sleep } from 'node:timers/promises';
import type {
  Account,
  AccountPosition,
  AccountTransactionsResponsePagination,
  Activity,
  Balance,
} from 'snaptrade-typescript-sdk';
import { readTransactions } from '../core/transactions.ts';
import { readLine, type Statement } from '../data/statement.ts';
import { reportSymbols, type SymbolRequest } from './symbol.ts';

const types = {
  BUY: 'buy',
  SELL: 'sell',
  REI: 'reinvest',
  DIVIDEND: 'dividend',
  SUBSTITUTE_DIVIDEND: 'dividend',
  CAPITAL_GAINS_LONG: 'dividend',
  CAPITAL_GAINS_SHORT: 'dividend',
  INTEREST: 'interest-or-fee',
  FEE: 'interest-or-fee',
  TAX: 'interest-or-fee',
  CONTRIBUTION: 'deposit',
  WITHDRAWAL: 'withdrawal',
  EXTERNAL_ASSET_TRANSFER_IN: 'asset-transfer',
  EXTERNAL_ASSET_TRANSFER_OUT: 'asset-transfer',
  TRANSFER: 'transfer',
} as const;

type Details = Pick<Account, 'raw_type' | 'sync_status'>;
type Entry = Partial<Activity> & Pick<Activity, 'type' | 'date'>;
type Answers = {
  details: Details;
  positions: AccountPosition[];
  balances: Balance[];
  transactions: Entry[];
  now: number;
};
type Failure = { step: string; status: number | null };
type Failed = { error: Failure; lastSync: string | null };
type Result = Statement & { transactionsComplete: boolean; unknownTypes: Record<string, number>; error?: Failure };

// Let 429 through Axios so the SDK does not retry it on its own fixed schedule.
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
    ): Response<{ data: Entry[]; pagination: AccountTransactionsResponsePagination }>;
  };
};

function retryAfter(headers: Record<string, unknown> | undefined) {
  const value = headers?.['retry-after'] ?? headers?.['Retry-After'];
  const text = typeof value === 'string' ? value.trim() : '';
  if (/^\d+$/.test(text)) return Math.max(1000, Number(text) * 1000);
  const delay = Date.parse(text) - Date.now();
  return delay > 0 ? delay : 1000;
}

function httpStatus(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
}

/** Fetch one account with the caller's signed SDK client. Keep only step and status on failure. */
export async function fetchAccount<Request extends { accountId: string }>(
  client: Client<Request>,
  request: Request,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<Answers | Failed> {
  const api = client.accountInformation;
  let remaining = 120_000;
  let step: keyof typeof api = 'getUserAccountDetails';
  let status: number | null = null;
  async function ask<T>(name: keyof typeof api, call: () => Response<T>): Promise<T> {
    step = name;
    for (;;) {
      status = null;
      const response = await call();
      if (response.status === undefined || (response.status >= 200 && response.status < 300)) return response.data;
      status = httpStatus(response.status);
      if (status !== 429) throw new Error();
      const delay = retryAfter(response.headers);
      if (delay > remaining) throw new Error();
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
    const limit = 1000;
    let expected: number | undefined;
    for (;;) {
      const offset = transactions.length;
      const page = await ask('getAccountTransactions', () =>
        api.getAccountTransactions({ ...request, offset, limit }, options),
      );
      const { data, pagination } = page;
      const { offset: actual, total } = pagination;
      if (!Array.isArray(data) || data.length > limit || (actual !== undefined && actual !== offset)) throw new Error();
      transactions.push(...data);
      if (total !== undefined && (!Number.isSafeInteger(total) || (expected !== undefined && total !== expected))) {
        throw new Error();
      }
      expected ??= total;
      if (expected !== undefined && (expected < transactions.length || (!data.length && expected > offset))) {
        throw new Error();
      }
      if (!data.length || transactions.length === expected) break;
    }
    return { details, positions: positions.results, balances, transactions, now: Date.now() };
  } catch (error) {
    if (error instanceof Object && 'status' in error) status = httpStatus(error.status);
    // Do not return a malformed sync timestamp with an error.
    return { error: { step, status }, lastSync: date(lastSync) ? lastSync : null };
  }
}

function date(value: unknown) {
  if (typeof value !== 'string') return;
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d))?$/.exec(
    value,
  );
  const day = match?.[1];
  if (!day) return;
  const midnight = new Date(`${day}T00:00:00Z`);
  const time = Date.parse(value.replace(' ', 'T'));
  if (Number.isFinite(time) && Number.isFinite(+midnight) && midnight.toISOString().startsWith(day)) {
    return { day, time: value === day ? null : time };
  }
}

function number(value: unknown) {
  if (value == null) return null;
  if (typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new Error();
}

function taxType(raw: string | null | undefined) {
  const type = typeof raw === 'string' ? raw.toUpperCase().replaceAll('_', ' ') : '';
  if (/\b(ROTH|TFSA|TAX[- ]?FREE)\b/.test(type)) return 'free';
  if (/\b(IRA|401K|401\(K\)|RRSP|DEFERRED)(?!\w)/.test(type)) return 'deferred';
  if (/\b(TAXABLE|INDIVIDUAL|JOINT|CASH|MARGIN|BROKERAGE)\b/.test(type)) return 'taxable';
  return null;
}

function instrumentKey(instrument: AccountPosition['instrument']) {
  return typeof instrument.id === 'string' && instrument.id.trim() ? instrument.id : undefined;
}

function instrumentCurrency(instrument: AccountPosition['instrument']) {
  return typeof instrument.currency === 'string' ? instrument.currency : undefined;
}

function positionRequest(
  instrument: AccountPosition['instrument'],
  currency: string | null | undefined,
): SymbolRequest {
  return {
    ticker: instrument.symbol,
    exchange: instrument.exchange,
    currency: instrumentCurrency(instrument),
    payment: typeof currency === 'string' ? currency : undefined,
    key: instrumentKey(instrument),
    listing: true,
    candidate: true,
  };
}

function transactionRequest(
  instrument: AccountPosition['instrument'],
  payment: string,
  candidate: boolean,
): SymbolRequest {
  return {
    ticker: instrument.symbol,
    exchange: instrument.exchange,
    currency: instrumentCurrency(instrument),
    payment,
    key: instrumentKey(instrument),
    listing: false,
    candidate,
  };
}

function positionLots(
  taxLots: AccountPosition['tax_lots'],
  symbol: string,
  currency: string,
): Statement['openLots']['rows'] | undefined {
  if (!taxLots?.length) return;
  try {
    return taxLots.map((lot) => {
      const size = number(lot.quantity);
      const acquired = date(lot.original_purchase_date);
      if (size === null || (lot.original_purchase_date != null && !acquired)) throw new Error();
      return {
        symbol,
        currency,
        quantity: lot.position_type === 'SHORT' ? -Math.abs(size) : size,
        cost: number(lot.cost_basis),
        acquired: acquired?.day ?? null,
      };
    });
  } catch {
    // Bad optional lot data cannot invalidate a readable holding.
  }
}

function positions(answers: Answers, complete: boolean, symbols: ReturnType<typeof reportSymbols>) {
  if (!Array.isArray(answers.balances)) throw new Error();
  const cash = new Map<string, number>();
  let known = complete;
  for (const { currency, cash: amount } of answers.balances) {
    const code = currency?.code;
    // The balance endpoint returns distinct currencies; duplicates are not separate cash lots.
    if (
      typeof code !== 'string' ||
      !code.trim() ||
      cash.has(code) ||
      typeof amount !== 'number' ||
      !Number.isFinite(amount)
    ) {
      known = false;
    } else {
      cash.set(code, amount);
    }
  }
  const lots: Statement['openLots']['rows'] = [];
  const rows = answers.positions.map(
    ({ instrument, currency, units, cost_basis, price, cash_equivalent, tax_lots }) => {
      const quantity = number(units);
      if (!currency || quantity === null || (cash_equivalent !== undefined && typeof cash_equivalent !== 'boolean')) {
        throw new Error();
      }
      const perShare = number(cost_basis);
      const pricePerShare = number(price);
      const cost = perShare === null ? null : quantity * perShare;
      const value = pricePerShare === null ? null : quantity * pricePerShare;
      if (cash_equivalent && quantity !== 0) {
        const amount = cash.get(currency);
        if (value === null || amount === undefined) known = false;
        else cash.set(currency, amount - value);
      }
      const symbol = symbols.resolve(positionRequest(instrument, currency));
      if (quantity !== 0) {
        const reported = positionLots(tax_lots, symbol, currency);
        if (reported) lots.push(...reported);
      }
      return { symbol, currency, quantity, cost, value };
    },
  );
  return {
    holdings: { complete, rows },
    // SnapTrade returns open tax lots only, so this snapshot can never be complete.
    openLots: { complete: false, rows: lots },
    cash: known ? [...cash].map(([currency, amount]) => ({ currency, amount })) : null,
  };
}

function transaction(one: Entry, account: string) {
  const kind = Object.hasOwn(types, one.type) ? types[one.type as keyof typeof types] : undefined;
  if (!kind || one.instrument?.kind.includes('option')) return;
  // The SDK also documents a stable `transaction_id` when the two wire references are absent.
  const [reference, id, stableId] = [one.external_reference_id, one.id, one.transaction_id].map((value) =>
    typeof value === 'string' && value.trim() ? value : undefined,
  );
  const key = reference ?? id ?? stableId;
  const pricedIn = one.priced_in;
  const symbol = one.instrument?.symbol ?? undefined;
  const currency =
    pricedIn?.kind === 'cash' ? pricedIn.code : pricedIn?.kind === 'crypto' ? pricedIn.symbol : undefined;
  if (!key || !currency) return;
  const base = { key, symbol, currency, date: date(one.date)?.day };
  const signed = number(one.amount);
  const amount = signed === null ? undefined : Math.abs(signed);
  let row: { kind: string } & Record<string, unknown>;
  switch (kind) {
    case 'buy':
    case 'sell':
    case 'reinvest': {
      const units = number(one.units);
      const fee = number(one.fee);
      row = {
        kind,
        quantity: units === null ? undefined : Math.abs(units),
        price: number(one.price) ?? undefined,
        amount: amount || undefined,
        fees: fee ? Math.abs(fee) : undefined,
      };
      break;
    }
    case 'transfer':
    case 'asset-transfer': {
      if (!symbol) {
        if (kind !== 'transfer' || signed === null) return;
        row = { kind: signed > 0 ? 'deposit' : 'withdrawal', amount };
      } else {
        const units = number(one.units);
        if (!units) return;
        row = {
          kind: units > 0 ? 'transfer-in' : 'transfer-out',
          quantity: Math.abs(units),
          marketValue: amount || undefined,
        };
      }
      break;
    }
    case 'interest-or-fee':
      row = { kind: signed !== null && signed > 0 ? 'interest' : 'fee', amount };
      break;
    default:
      // A reversed dividend has no matching kind; do not turn it into income.
      row = { kind, amount: kind === 'dividend' ? signed : amount };
  }
  const result = { ...base, ...row };
  const [validated] = readTransactions([{ ...result, account }]);
  const cash = kind === 'interest-or-fee' || kind === 'deposit' || kind === 'withdrawal';
  const request =
    symbol && one.instrument ? transactionRequest(one.instrument, currency, !(kind === 'dividend' || cash)) : undefined;
  // A repeated page row can be dropped, but the statement day alone cannot identify a fill.
  const identity = () => JSON.stringify([stableId ?? id, one.type, one.date, validated]);
  return { row: result, request, identity };
}

/** Turn one account's answers into a draft. Different broker keys are kept for take-in to reconcile. */
export function readAccount(answers: Answers | Failed, account: Omit<Statement['account'], 'taxType'>): Result {
  const details = 'details' in answers ? answers.details : undefined;
  const sync = details?.sync_status;
  const last = date('error' in answers ? answers.lastSync : sync?.holdings?.last_successful_sync);
  const empty: Result = {
    type: 'statement',
    source: 'snaptrade',
    // A failed or never-synced draft needs a day, but must not claim today's date.
    day: last?.day ?? '1970-01-01',
    account: { ...account, taxType: taxType(details?.raw_type) },
    holdings: { complete: false, rows: [] },
    cash: null,
    transactions: [],
    transactionsComplete: false,
    unknownTypes: {},
    openLots: { complete: false, rows: [] },
    closedLots: [],
  };
  if ('error' in answers) return { ...empty, error: answers.error };
  try {
    const age = last?.time == null ? NaN : answers.now - last.time;
    const fresh = age >= 0 && age <= 3 * 86_400_000;
    const complete =
      fresh &&
      sync?.holdings?.initial_sync_completed === true &&
      (sync.holdings.holdings_unavailable === false || sync.holdings.holdings_unavailable === undefined);
    const unknown = new Map<string, number>();
    const symbols = reportSymbols();
    for (const position of answers.positions) {
      symbols.countExchange(position?.instrument?.exchange);
      if (position?.instrument) symbols.note(positionRequest(position.instrument, position.currency));
    }
    const pending: (NonNullable<ReturnType<typeof transaction>> & { unknownType: string })[] = [];
    // The API sends newest first, including within a day; lots need oldest first.
    for (const one of answers.transactions.toReversed()) {
      const type = typeof one?.type === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(one.type) ? one.type : 'unknown';
      symbols.countExchange(one?.instrument?.exchange);
      try {
        const entry = transaction(one, account.id);
        if (entry) {
          if (entry.request) symbols.note(entry.request);
          pending.push({ ...entry, unknownType: type });
          continue;
        }
      } catch {
        // Keep readable transactions, but never call a partial history complete.
      }
      unknown.set(type, (unknown.get(type) ?? 0) + 1);
    }
    const snapshot = positions(answers, complete, symbols);
    const transactions: typeof pending = [];
    for (const entry of pending) {
      try {
        if (entry.request) entry.row.symbol = symbols.resolve(entry.request);
        transactions.push(entry);
      } catch {
        unknown.set(entry.unknownType, (unknown.get(entry.unknownType) ?? 0) + 1);
      }
    }
    // Reserve raw keys before suffixing, so a generated key cannot take another row's broker key.
    const used = new Set(transactions.map(({ row }) => row.key));
    const byKey = new Map<string, { identities: Set<string>; next: number }>();
    const rows = transactions.flatMap(({ row, identity }) => {
      const key = row.key;
      const group = byKey.get(key);
      const id = identity();
      if (!group) {
        byKey.set(key, { identities: new Set([id]), next: 2 });
        return [row];
      }
      if (group.identities.has(id)) return [];
      group.identities.add(id);
      do {
        row.key = `${key}:${group.next++}`;
      } while (used.has(row.key));
      used.add(row.key);
      return [row];
    });
    const statement = readLine({ ...empty, ...snapshot, transactions: rows });
    if (statement.type !== 'statement') throw new Error();
    const unknownTypes = new Map(unknown);
    for (const [code, count] of symbols.unknownExchanges()) {
      unknownTypes.set(code, (unknownTypes.get(code) ?? 0) + count);
    }
    return {
      ...statement,
      transactionsComplete: fresh && sync?.transactions?.initial_sync_completed === true && !unknown.size,
      unknownTypes: Object.fromEntries(unknownTypes),
    };
  } catch {
    return { ...empty, error: { step: 'readAccount', status: null } };
  }
}
