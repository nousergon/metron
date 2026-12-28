import { type Close, type Holding, values } from './values.ts';

type CashEntry = { currency: string; amount: number };

export type EveningCash = number | null | Readonly<Record<string, number>> | readonly CashEntry[];

type EveningTransaction = {
  key: string;
  date: string;
  countedOn?: string | null;
};

type EveningTransactions =
  | readonly EveningTransaction[]
  | Readonly<Record<string, { date: string; countedOn?: string | null }>>;

export type EveningInput = {
  day: string;
  holdings: readonly Holding[];
  cash?: EveningCash;
  transactions: EveningTransactions;
  closes?: Record<string, Close | undefined>;
  rates?: Record<string, number | null | undefined>;
};

export type EveningResult = {
  value: number | null;
  cost: number | null;
  cash: number | null;
  shares: Record<string, number>;
  withoutPrice: string[];
  counted: string[];
};

function ownRate(rates: Record<string, number | null | undefined>, currency: string): number | null {
  if (currency === 'USD') return 1;
  const rate = Object.hasOwn(rates, currency) ? rates[currency] : undefined;
  return typeof rate === 'number' && rate !== 1 ? rate : null;
}

function cashInDollars(cash: EveningCash | undefined, rates: Record<string, number | null | undefined>) {
  if (cash === null) return null;
  if (cash === undefined) return 0;
  if (typeof cash === 'number') return cash;
  const entries: readonly (readonly [string, number])[] = Array.isArray(cash)
    ? (cash as readonly CashEntry[]).map((one) => [one.currency, one.amount] as const)
    : Object.entries(cash as Readonly<Record<string, number>>);
  let total = 0;
  for (const [currency, amount] of entries) {
    if (amount === 0) continue;
    const rate = ownRate(rates, currency);
    if (rate === null) return null;
    total += amount * rate;
  }
  return total;
}

function countedKeys(transactions: EveningTransactions, day: string): string[] {
  const counted: string[] = [];
  if (Array.isArray(transactions)) {
    for (const one of transactions as readonly EveningTransaction[]) {
      if (!one.countedOn && one.date <= day) counted.push(one.key);
    }
    return counted;
  }
  for (const [key, one] of Object.entries(
    transactions as Readonly<Record<string, { date: string; countedOn?: string | null }>>,
  )) {
    if (!one.countedOn && one.date <= day) counted.push(key);
  }
  return counted;
}

/** What one account is worth on one evening, from that evening's statement. */
export function evening(input: EveningInput): EveningResult {
  const day = input.day;
  const rates = input.rates ?? {};
  const closes = Object.fromEntries(Object.entries(input.closes ?? {}).filter(([, close]) => close?.day === day));
  const holdings = input.holdings.map((holding) => {
    if (holding.brokerValue === undefined || holding.brokerDay === day) return holding;
    const { brokerValue, brokerDay, ...rest } = holding;
    return rest;
  });
  const valued = values({ holdings, closes, rates });
  const shares = new Map<string, number>();
  for (const holding of input.holdings) {
    shares.set(holding.symbol, (shares.get(holding.symbol) ?? 0) + holding.quantity);
  }
  return {
    value: valued.total.value,
    cost: valued.holdings.some((one) => one.cost === null) ? null : valued.total.cost,
    cash: cashInDollars(input.cash, rates),
    shares: Object.fromEntries(shares),
    withoutPrice: valued.total.withoutPrice,
    counted: countedKeys(input.transactions, day),
  };
}
