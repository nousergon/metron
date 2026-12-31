import type { Transaction } from './transactions.ts';
import { rateOf, type ValuesInput, values } from './values.ts';

type CashBalance = { currency: string; amount: number };
type Cash = number | Readonly<Record<string, number>> | readonly CashBalance[] | null;
type EveningTransaction = Pick<Transaction, 'date'> & { key: string; countedOn?: string | null };

type EveningInput = Pick<ValuesInput, 'holdings'> &
  Partial<Pick<ValuesInput, 'closes' | 'rates'>> & {
    day: string;
    cash?: Cash;
    transactions: readonly EveningTransaction[];
  };

export function cashInDollars(cash: Cash | undefined, rates: ValuesInput['rates']): number | null {
  if (cash == null) return null;
  if (typeof cash === 'number') return Number.isFinite(cash) ? cash : null;
  const entries: readonly (readonly [string, number])[] = Array.isArray(cash)
    ? (cash as readonly CashBalance[]).map(({ currency, amount }) => [currency, amount] as const)
    : Object.entries(cash);
  let total = 0;
  for (const [currency, amount] of entries) {
    if (amount === 0) continue;
    const rate = rateOf(currency, rates);
    if (rate === null || !Number.isFinite(amount)) return null;
    total += amount * rate;
  }
  return Number.isFinite(total) ? total : null;
}

/** Values one account's reported holdings and cash, and selects transactions to mark on this day. */
export function evening({ day, holdings, cash, transactions, closes = {}, rates = {} }: EveningInput) {
  const priced = values({
    holdings: holdings.map(({ brokerValue, brokerDay, ...holding }) =>
      brokerDay === day && brokerValue !== undefined && Number.isFinite(brokerValue)
        ? { ...holding, brokerValue, brokerDay }
        : holding,
    ),
    closes: Object.fromEntries(
      Object.entries(closes).filter(([, close]) => close?.day === day && Number.isFinite(close.close)),
    ),
    rates,
  });
  const shares = new Map<string, number>();
  for (const { symbol, quantity } of holdings) {
    shares.set(symbol, (shares.get(symbol) ?? 0) + quantity);
  }
  return {
    // Unpriced holdings are reported separately; a priced holding without FX makes the dollar sum unknown.
    value:
      !Number.isFinite(priced.total.value) || priced.holdings.some((one) => one.price !== null && one.value === null)
        ? null
        : priced.total.value,
    cost:
      !Number.isFinite(priced.total.cost) || priced.holdings.some((one) => one.cost === null)
        ? null
        : priced.total.cost,
    cash: cashInDollars(cash, rates),
    shares: Object.fromEntries(shares),
    withoutPrice: priced.holdings.filter((one) => one.value === null).map((one) => one.symbol),
    counted: transactions.filter((one) => !one.countedOn && one.date <= day).map((one) => one.key),
  };
}
