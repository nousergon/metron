/** From the transactions to what is held, what it cost and what each sale earned. First in, first out. */
import type { Transaction } from './transactions.ts';

export type Term = 'long' | 'short' | 'unknown';

/** The day and cost of shares that arrived without them, as the owner entered them. `date` is the day of the transfer. */
export type EnteredCost = { account: string; symbol: string; date: string; acquired: string; costPerShare: number };

export type OpenLot = {
  account: string;
  symbol: string;
  currency: string;
  acquired: string | null;
  quantity: number;
  costPerShare: number | null;
  cost: number | null;
};

export type ClosedLot = {
  account: string;
  symbol: string;
  currency: string;
  acquired: string | null;
  closed: string;
  quantity: number;
  proceeds: number;
  cost: number | null;
  gain: number | null;
  term: Term;
};

export type Lots = {
  open: OpenLot[];
  closed: ClosedLot[];
  /** Dollars by account. */
  cash: Record<string, number>;
  /** Every other currency, by account and currency. */
  otherCash: Record<string, Record<string, number>>;
  incomplete: { account: string; symbol: string }[];
};

export type Position = {
  account: string;
  symbol: string;
  shares: number;
  cost: number | null;
  averageCost: number | null;
  firstDay: string | null;
  meanDaysHeld: number | null;
};

type Lot = Pick<OpenLot, 'currency' | 'acquired' | 'quantity' | 'costPerShare'>;
type Holding = { account: string; symbol: string; lots: Lot[]; complete: boolean };
type CashMove = { account: string; currency: string; value: number; holding: Holding | undefined };

/** Less than this much of a share is nothing. */
export const NOTHING = 1e-9;
const DAY = 86_400_000;

/** Long from the day after the purchase, one year later by the calendar. A 29 February that isn't there is 1 March. */
export function term(acquired: string | null, day: string): Term {
  if (acquired === null) return 'unknown';
  const long = new Date(Date.parse(`${acquired}T00:00:00Z`) + DAY);
  long.setUTCFullYear(long.getUTCFullYear() + 1);
  return day >= long.toISOString().slice(0, 10) ? 'long' : 'short';
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Oldest first; lots without a day go last. */
function compareDays(a: string | null, b: string | null): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  return compare(a, b);
}

function add(lots: Lot[], lot: Lot): void {
  if (lot.quantity < NOTHING) return;
  const later = lots.findIndex((one) => compareDays(one.acquired, lot.acquired) > 0);
  lots.splice(later === -1 ? lots.length : later, 0, lot);
}

/** Takes shares from the oldest lots. Returns the parts taken, or nothing if the lots don't have that many. */
function take(lots: Lot[], quantity: number): Lot[] | undefined {
  const parts: Lot[] = [];
  let rest = quantity;
  while (rest >= NOTHING) {
    const lot = lots[0];
    if (lot === undefined) return undefined;
    const taken = Math.min(lot.quantity, rest);
    parts.push({ ...lot, quantity: taken });
    lot.quantity -= taken;
    rest -= taken;
    if (lot.quantity < NOTHING) lots.shift();
  }
  return parts;
}

/** Takes the transactions in the order of `readTransactions`. */
export function lots(transactions: readonly Transaction[], enteredCosts: readonly EnteredCost[] = []): Lots {
  const holdings = new Map<string, Holding>();
  const sales: { holding: Holding; part: ClosedLot }[] = [];
  const moves: CashMove[] = [];

  function holdingOf(account: string, symbol: string): Holding {
    const key = JSON.stringify([account, symbol]);
    let holding = holdings.get(key);
    if (holding === undefined) {
      holding = { account, symbol, lots: [], complete: true };
      holdings.set(key, holding);
    }
    return holding;
  }

  for (const one of transactions) {
    const { account, currency, date } = one;
    const holding = 'symbol' in one && one.symbol !== undefined ? holdingOf(account, one.symbol) : undefined;
    const move = (value: number, of = currency) => moves.push({ account, currency: of, value, holding });

    switch (one.kind) {
      case 'buy':
      case 'reinvest': {
        if (one.quantity < NOTHING) break;
        const fees = one.fees ?? 0;
        // Without a price the amount is the cost, and the fees are already in it.
        const cost = one.price ? one.quantity * one.price + fees : (one.amount ?? 0);
        add(holdingOf(account, one.symbol).lots, {
          currency,
          acquired: date,
          quantity: one.quantity,
          costPerShare: cost / one.quantity,
        });
        move(-cost);
        break;
      }
      case 'sell': {
        if (one.quantity < NOTHING) break;
        const sold = holdingOf(account, one.symbol);
        const perShare = one.price - (one.fees ?? 0) / one.quantity;
        const parts = take(sold.lots, one.quantity);
        if (parts === undefined) sold.complete = false;
        for (const { acquired, quantity, costPerShare, currency: paid } of parts ?? []) {
          const proceeds = quantity * perShare;
          // A cost in another currency than the sale can't be taken from it.
          const cost = costPerShare === null || paid !== currency ? null : quantity * costPerShare;
          const gain = cost === null ? null : proceeds - cost;
          const part = {
            account,
            symbol: one.symbol,
            currency,
            acquired,
            closed: date,
            quantity,
            proceeds,
            cost,
            gain,
          };
          sales.push({ holding: sold, part: { ...part, term: term(acquired, date) } });
        }
        move(one.quantity * perShare);
        break;
      }
      case 'split': {
        const split = holdingOf(account, one.symbol);
        for (const lot of split.lots) {
          lot.quantity *= one.ratio;
          if (lot.costPerShare !== null) lot.costPerShare /= one.ratio;
        }
        // A reverse split can leave a lot with nothing: it is gone, so no sale or later split finds it.
        split.lots = split.lots.filter((lot) => lot.quantity >= NOTHING);
        break;
      }
      case 'transfer-in': {
        const { symbol, quantity, costPerShare } = one;
        const known =
          typeof costPerShare === 'number'
            ? { acquired: one.acquired ?? null, costPerShare } // Not the day of the transfer: the term would be wrong.
            : enteredCosts.find((it) => it.account === account && it.symbol === symbol && it.date === date);
        add(holdingOf(account, symbol).lots, {
          currency,
          acquired: known?.acquired ?? null,
          quantity,
          costPerShare: known?.costPerShare ?? null,
        });
        break;
      }
      case 'transfer-out': {
        const sent = holdingOf(account, one.symbol);
        if (take(sent.lots, one.quantity) === undefined) sent.complete = false;
        break;
      }
      case 'dividend':
      case 'interest':
      case 'deposit':
        move(one.amount);
        break;
      case 'withdrawal':
      case 'fee':
        move(-one.amount);
        break;
      case 'exchange':
        move(-one.amount);
        move(one.toAmount, one.toCurrency);
        break;
    }
  }

  const cash = new Map<string, number>();
  const other = new Map<string, Map<string, number>>();
  for (const { account, currency, value, holding } of moves) {
    if (holding?.complete === false) continue;
    if (currency === 'USD') {
      cash.set(account, (cash.get(account) ?? 0) + value);
    } else {
      const currencies = other.get(account) ?? new Map<string, number>();
      currencies.set(currency, (currencies.get(currency) ?? 0) + value);
      other.set(account, currencies);
    }
  }

  const sorted = [...holdings.values()].sort((a, b) => compare(a.account, b.account) || compare(a.symbol, b.symbol));
  const open: OpenLot[] = [];
  const incomplete: Lots['incomplete'] = [];
  for (const { account, symbol, lots: held, complete } of sorted) {
    if (!complete) {
      incomplete.push({ account, symbol });
      continue;
    }
    for (const { currency, acquired, quantity, costPerShare } of held) {
      const cost = costPerShare === null ? null : quantity * costPerShare;
      open.push({ account, symbol, currency, acquired, quantity, costPerShare, cost });
    }
  }

  return {
    open,
    // The sort is stable: within an account the sales and their lots stay in order.
    closed: sales
      .filter(({ holding }) => holding.complete)
      .map(({ part }) => part)
      .sort((a, b) => compare(a.account, b.account)),
    cash: Object.fromEntries(cash),
    otherCash: Object.fromEntries([...other].map(([account, currencies]) => [account, Object.fromEntries(currencies)])),
    incomplete,
  };
}

/**
 * One row per account and symbol, from the open lots. The mean of days held up to `day` is weighted by shares.
 * What one lot doesn't know, its position doesn't either.
 */
export function positions(result: Pick<Lots, 'open'>, day: string): Position[] {
  const groups = new Map<string, [OpenLot, ...OpenLot[]]>();
  for (const lot of result.open) {
    const key = JSON.stringify([lot.account, lot.symbol]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [lot]);
    else group.push(lot);
  }

  return [...groups.values()].map((group) => {
    const [{ account, symbol, currency }] = group;
    let shares = 0;
    let cost: number | null = 0;
    let firstDay: string | null = group[0].acquired;
    let shareDays: number | null = 0;
    for (const lot of group) {
      shares += lot.quantity;
      // Costs in two currencies have no sum.
      cost = cost === null || lot.cost === null || lot.currency !== currency ? null : cost + lot.cost;
      if (lot.acquired === null || firstDay === null || shareDays === null) {
        firstDay = null;
        shareDays = null;
      } else {
        if (lot.acquired < firstDay) firstDay = lot.acquired;
        shareDays += lot.quantity * ((Date.parse(day) - Date.parse(lot.acquired)) / DAY);
      }
    }
    return {
      account,
      symbol,
      shares,
      cost,
      averageCost: cost === null ? null : cost / shares,
      firstDay,
      meanDaysHeld: shareDays === null ? null : shareDays / shares,
    };
  });
}
