import { rateOf, type ValuesInput, values } from './values.ts';

type CashBalance = { currency: string; amount: number };
type Cash = number | Readonly<Record<string, number>> | readonly CashBalance[] | null;

type EveningInput = Pick<ValuesInput, 'holdings'> &
  Partial<Pick<ValuesInput, 'closes' | 'rates'>> & {
    day: string;
    cash?: Cash;
  };

function entriesOf(cash: Exclude<Cash, number | null>): readonly (readonly [string, number])[] {
  return Array.isArray(cash)
    ? (cash as readonly CashBalance[]).map(({ currency, amount }) => [currency, amount] as const)
    : Object.entries(cash);
}

export function cashInDollars(cash: Cash | undefined, rates: ValuesInput['rates']): number | null {
  if (cash == null) return null;
  if (typeof cash === 'number') return Number.isFinite(cash) ? cash : null;
  let total = 0;
  for (const [currency, amount] of entriesOf(cash)) {
    if (amount === 0) continue;
    const rate = rateOf(currency, rates);
    if (rate === null || !Number.isFinite(amount)) return null;
    total += amount * rate;
  }
  return Number.isFinite(total) ? total : null;
}

/** Null if the cash isn't known, or only as a sum in dollars. */
function byCurrency(cash: Cash | undefined) {
  if (cash == null || typeof cash === 'number') return null;
  const balances = new Map<string, number>();
  for (const [currency, amount] of entriesOf(cash)) balances.set(currency, (balances.get(currency) ?? 0) + amount);
  return Object.fromEntries(balances);
}

/** Shares of a recorded evening that had no price, and what the broker reports of the symbol. What isn't known is null. */
export type Missing = {
  symbol: string;
  quantity: number | null;
  currency: string | null;
  broker: { day: string | null; quantity: number; value: number | null } | null;
};

/** Only a close of the evening's own day says what shares were worth then. */
function ofDay(closes: ValuesInput['closes'], day: string) {
  return Object.fromEntries(
    Object.entries(closes).filter(([, close]) => close?.day === day && Number.isFinite(close.close)),
  );
}

/** What the prices that came since add to a recorded evening, in dollars, and which symbols still lack one. */
export function complete({
  day,
  missing,
  closes,
  rates,
}: Pick<ValuesInput, 'closes' | 'rates'> & { day: string; missing: readonly Missing[] }) {
  const known = missing.flatMap(({ symbol, quantity, currency }) =>
    quantity === null || currency === null ? [] : [{ symbol, quantity, currency }],
  );
  // The broker may have reported other shares than the evening had, so its value counts as a price for one.
  const brokers = missing.flatMap(({ symbol, broker }) =>
    broker?.day === day && broker.value !== null && broker.quantity !== 0
      ? [[symbol, { day, close: broker.value / broker.quantity }] as const]
      : [],
  );
  const prices = { ...Object.fromEntries(brokers), ...ofDay(closes, day) };
  const found = new Map<string, number>();
  for (const { symbol, value } of values({ holdings: known, closes: prices, rates }).holdings) {
    if (value !== null && Number.isFinite(value)) found.set(symbol, value);
  }
  return {
    added: [...found.values()].reduce((sum, value) => sum + value, 0),
    withoutPrice: missing.flatMap(({ symbol }) => (found.has(symbol) ? [] : [symbol])),
  };
}

/** Values one account's reported holdings and cash. */
export function evening({ day, holdings, cash, closes = {}, rates = {} }: EveningInput) {
  const priced = values({
    holdings: holdings.map(({ brokerValue, brokerDay, ...holding }) =>
      brokerDay === day && brokerValue !== undefined && Number.isFinite(brokerValue)
        ? { ...holding, brokerValue, brokerDay }
        : holding,
    ),
    closes: ofDay(closes, day),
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
    balances: byCurrency(cash),
    shares: Object.fromEntries(shares),
    withoutPrice: priced.holdings.filter((one) => one.value === null).map((one) => one.symbol),
  };
}
