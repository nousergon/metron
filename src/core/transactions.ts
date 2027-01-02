type BaseTransaction = {
  date: string;
  account: string;
  currency: string;
};

/** One transaction. The kind says which fields it carries and which way money or shares move. */
export type Transaction =
  | (BaseTransaction & {
      kind: 'buy';
      symbol: string;
      quantity: number;
      price?: number;
      amount?: number;
      fees?: number;
    })
  | (BaseTransaction & {
      kind: 'reinvest';
      symbol: string;
      quantity: number;
      price?: number;
      amount?: number;
      fees?: number;
    })
  | (BaseTransaction & {
      kind: 'sell';
      symbol: string;
      quantity: number;
      price: number;
      amount?: number;
      fees?: number;
    })
  | (BaseTransaction & { kind: 'dividend'; symbol: string; amount: number })
  | (BaseTransaction & { kind: 'interest'; amount: number; symbol?: string })
  | (BaseTransaction & { kind: 'deposit'; amount: number; symbol?: string })
  | (BaseTransaction & { kind: 'withdrawal'; amount: number; symbol?: string })
  | (BaseTransaction & { kind: 'fee'; amount: number; symbol?: string })
  | (BaseTransaction & { kind: 'split'; symbol: string; ratio: number })
  | (BaseTransaction & {
      kind: 'transfer-in';
      symbol: string;
      quantity: number;
      costPerShare?: number | null;
      marketValue?: number;
      acquired?: string;
    })
  | (BaseTransaction & {
      kind: 'transfer-out';
      symbol: string;
      quantity: number;
      marketValue?: number;
    })
  | (BaseTransaction & {
      kind: 'exchange';
      amount: number;
      toAmount: number;
      toCurrency: string;
    });

type ShareMove = Extract<Transaction, { kind: 'buy' | 'reinvest' | 'sell' | 'split' | 'transfer-in' | 'transfer-out' }>;

export function movesShares<Row extends Transaction>(one: Row): one is Row & ShareMove {
  return ['buy', 'reinvest', 'sell', 'split', 'transfer-in', 'transfer-out'].includes(one.kind);
}

/** How many shares of its symbol there are after it. */
export function sharesAfter(one: ShareMove, shares: number): number {
  if (one.kind === 'split') return shares * one.ratio;
  return one.kind === 'sell' || one.kind === 'transfer-out' ? shares - one.quantity : shares + one.quantity;
}

/** What it adds to the cash of each currency. */
export function cashMoves(one: Transaction): [currency: string, amount: number][] {
  const currency = one.currency ?? 'USD';
  switch (one.kind) {
    case 'deposit':
    case 'dividend':
    case 'interest':
      return [[currency, one.amount]];
    case 'withdrawal':
    case 'fee':
      return [[currency, -one.amount]];
    case 'exchange':
      return [
        [currency, -one.amount],
        [one.toCurrency, one.toAmount],
      ];
    case 'buy':
    case 'reinvest':
    case 'sell': {
      const sign = one.kind === 'sell' ? -1 : 1;
      // An amount given in place of a purchase price already includes the fees.
      return [[currency, -(one.price ? sign * one.quantity * one.price + (one.fees ?? 0) : (one.amount ?? 0))]];
    }
    default:
      return [];
  }
}

const KINDS = [
  'buy',
  'reinvest',
  'sell',
  'dividend',
  'interest',
  'deposit',
  'withdrawal',
  'fee',
  'split',
  'transfer-in',
  'transfer-out',
  'exchange',
] as const;

type Kind = (typeof KINDS)[number];

const KIND_SET: ReadonlySet<string> = new Set(KINDS);
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function fail(index: number, field: string, problem: string): never {
  throw new Error(`transaction ${index + 1} (index ${index}): field "${field}" ${problem}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRealDay(value: string): boolean {
  const match = DATE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const last = days[month - 1];
  return last !== undefined && day <= last;
}

function requiredDay(value: unknown, index: number, field: string): string {
  if (value === undefined) fail(index, field, 'is missing');
  if (typeof value !== 'string') fail(index, field, 'must be a day in YYYY-MM-DD form');
  if (!isRealDay(value)) fail(index, field, 'is not a real day in YYYY-MM-DD form');
  return value;
}

function optionalDay(value: unknown, index: number, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredDay(value, index, field);
}

function requiredText(value: unknown, index: number, field: string): string {
  if (value === undefined) fail(index, field, 'is missing');
  if (typeof value !== 'string' || value.trim().length === 0) fail(index, field, 'must be a non-empty string');
  return value;
}

function optionalText(value: unknown, index: number, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredText(value, index, field);
}

function requiredNumber(value: unknown, index: number, field: string, allowZero = false): number {
  if (value === undefined) fail(index, field, 'is missing');
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(index, field, allowZero ? 'must be zero or a positive finite number' : 'must be a positive finite number');
  }
  if (value < 0 || (value === 0 && !allowZero)) {
    fail(index, field, allowZero ? 'must be zero or a positive finite number' : 'must be a positive finite number');
  }
  return value;
}

function optionalNumber(value: unknown, index: number, field: string, allowZero = false): number | undefined {
  if (value === undefined) return undefined;
  return requiredNumber(value, index, field, allowZero);
}

function divideBondQuantity(quantity: number, price: number, amount: number): number {
  const ratio = (quantity * price) / (100 * amount);
  return ratio >= 0.8 && ratio <= 1.25 ? quantity / 100 : quantity;
}

function readPurchase(raw: Record<string, unknown>, index: number) {
  const symbol = requiredText(raw.symbol, index, 'symbol');
  const rawQuantity = requiredNumber(raw.quantity, index, 'quantity');
  const price = optionalNumber(raw.price, index, 'price', raw.amount !== undefined);
  const amount = optionalNumber(raw.amount, index, 'amount');
  if (price === undefined && amount === undefined) fail(index, 'price or amount', 'is missing');
  const fees = optionalNumber(raw.fees, index, 'fees');
  const quantity =
    price !== undefined && amount !== undefined ? divideBondQuantity(rawQuantity, price, amount) : rawQuantity;
  return {
    symbol,
    quantity,
    ...(price === undefined ? {} : { price }),
    ...(amount === undefined ? {} : { amount }),
    ...(fees === undefined ? {} : { fees }),
  };
}

function readOne(value: unknown, index: number): Transaction {
  if (!isRecord(value)) fail(index, 'transaction', 'must be an object');
  const raw = value;
  const date = requiredDay(raw.date, index, 'date');
  const account = requiredText(raw.account, index, 'account');
  const rawKind = raw.kind;
  if (rawKind === undefined) fail(index, 'kind', 'is missing');
  if (typeof rawKind !== 'string' || !KIND_SET.has(rawKind)) fail(index, 'kind', 'is not a known kind');
  const kind = rawKind as Kind;
  const currency =
    kind === 'exchange' || raw.currency !== undefined ? requiredText(raw.currency, index, 'currency') : 'USD';
  const base: BaseTransaction = { date, account, currency };

  switch (kind) {
    case 'buy':
      return { ...base, kind: 'buy', ...readPurchase(raw, index) };
    case 'reinvest':
      return { ...base, kind: 'reinvest', ...readPurchase(raw, index) };
    case 'sell': {
      const symbol = requiredText(raw.symbol, index, 'symbol');
      const rawQuantity = requiredNumber(raw.quantity, index, 'quantity');
      const price = requiredNumber(raw.price, index, 'price');
      const amount = optionalNumber(raw.amount, index, 'amount');
      const fees = optionalNumber(raw.fees, index, 'fees');
      const quantity = amount === undefined ? rawQuantity : divideBondQuantity(rawQuantity, price, amount);
      return {
        ...base,
        kind: 'sell',
        symbol,
        quantity,
        price,
        ...(amount === undefined ? {} : { amount }),
        ...(fees === undefined ? {} : { fees }),
      };
    }
    case 'dividend':
      return {
        ...base,
        kind: 'dividend',
        symbol: requiredText(raw.symbol, index, 'symbol'),
        amount: requiredNumber(raw.amount, index, 'amount'),
      };
    case 'interest':
    case 'deposit':
    case 'withdrawal':
    case 'fee': {
      const amount = requiredNumber(raw.amount, index, 'amount');
      const symbol = optionalText(raw.symbol, index, 'symbol');
      return {
        ...base,
        kind,
        amount,
        ...(symbol === undefined ? {} : { symbol }),
      };
    }
    case 'split':
      return {
        ...base,
        kind: 'split',
        symbol: requiredText(raw.symbol, index, 'symbol'),
        ratio: requiredNumber(raw.ratio, index, 'ratio'),
      };
    case 'transfer-in': {
      const symbol = requiredText(raw.symbol, index, 'symbol');
      const quantity = requiredNumber(raw.quantity, index, 'quantity');
      let costPerShare: number | null | undefined;
      if (raw.costPerShare === undefined) costPerShare = undefined;
      else if (raw.costPerShare === null) costPerShare = null;
      else costPerShare = requiredNumber(raw.costPerShare, index, 'costPerShare', true);
      const marketValue = optionalNumber(raw.marketValue, index, 'marketValue');
      const acquired = optionalDay(raw.acquired, index, 'acquired');
      return {
        ...base,
        kind: 'transfer-in',
        symbol,
        quantity,
        ...(costPerShare === undefined ? {} : { costPerShare }),
        ...(marketValue === undefined ? {} : { marketValue }),
        ...(acquired === undefined ? {} : { acquired }),
      };
    }
    case 'transfer-out': {
      const symbol = requiredText(raw.symbol, index, 'symbol');
      const quantity = requiredNumber(raw.quantity, index, 'quantity');
      const marketValue = optionalNumber(raw.marketValue, index, 'marketValue');
      return {
        ...base,
        kind: 'transfer-out',
        symbol,
        quantity,
        ...(marketValue === undefined ? {} : { marketValue }),
      };
    }
    case 'exchange':
      return {
        ...base,
        kind: 'exchange',
        amount: requiredNumber(raw.amount, index, 'amount'),
        toAmount: requiredNumber(raw.toAmount, index, 'toAmount'),
        toCurrency: requiredText(raw.toCurrency, index, 'toCurrency'),
      };
  }
}

/** Reads a list of unknown transactions, checks every field, sorts by day and keeps same-day order. */
export function readTransactions(value: unknown): Transaction[] {
  if (!Array.isArray(value)) throw new Error('transactions must be an array');
  const transactions = value.map((one, index) => readOne(one, index));
  return transactions.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}
