/** One holding, with its cost in its own currency. */
export type Holding = {
  symbol: string;
  quantity: number;
  cost?: number | null;
  currency: string;
  brokerValue?: number;
  brokerDay?: string;
};

/** The last close of a symbol. */
export type Close = {
  close: number;
  day: string;
};

/** The newest quote of a symbol, with the close before it. */
export type Quote = {
  last: number;
  previous: number | null;
  day: string;
  from?: 'quote' | 'close';
};

export type ValuesInput = {
  holdings: readonly Holding[];
  closes: Record<string, Close | undefined>;
  quotes?: Record<string, Quote | undefined>;
  rates: Record<string, number | null | undefined>;
};

export type PriceFrom = 'quote' | 'close' | 'broker' | null;

export type HoldingValue = {
  symbol: string;
  quantity: number;
  price: number | null;
  priceDay: string | null;
  priceFrom: PriceFrom;
  valueLocal: number | null;
  value: number | null;
  cost: number | null;
  gain: number | null;
  gainShare: number | null;
  dayChange: number | null;
  dayShare: number | null;
};

export type ValuesResult = {
  holdings: HoldingValue[];
  total: {
    value: number;
    cost: number;
    gain: number;
    dayChange: number | null;
    dayShare: number | null;
    withoutPrice: string[];
    withoutRate: string[];
    withoutCost: string[];
  };
};

function own<T>(map: Record<string, T | undefined> | undefined, key: string): T | undefined {
  if (map === undefined || !Object.hasOwn(map, key)) return undefined;
  return map[key];
}

export function rateOf(currency: string, rates: ValuesInput['rates']): number | null {
  if (currency === 'USD') return 1;
  const rate = own(rates, currency);
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 && rate !== 1 ? rate : null;
}

export const dollars = { style: 'currency', currency: 'USD' } as const;
const { maximumFractionDigits } = new Intl.NumberFormat('en-US', dollars).resolvedOptions();
const cents = new Intl.NumberFormat('en-US', { maximumFractionDigits, useGrouping: false });

/** Round dollar amounts before adding the figures shown in a table. */
export function roundDollars(value: number): number {
  return Number(cents.format(value));
}

export function gainShare(gain: number | null, cost: number | null): number | null {
  return gain !== null && cost !== null && cost !== 0 ? gain / cost : null;
}

/** Values each holding in its own currency and in dollars, and sums the known ones. */
export function values(input: ValuesInput): ValuesResult {
  const holdings: HoldingValue[] = [];
  const withoutPrice: string[] = [];
  const withoutRate: string[] = [];
  const withoutCost: string[] = [];
  let totalValue = 0;
  let totalCost = 0;
  let totalGain = 0;
  let dayChangeSum = 0;
  let dayChangeCount = 0;
  let previousValueSum = 0;

  for (const holding of input.holdings) {
    const quote = own(input.quotes, holding.symbol);
    const close = own(input.closes, holding.symbol);
    const rate = rateOf(holding.currency, input.rates);

    let price: number | null = null;
    let priceDay: string | null = null;
    let priceFrom: PriceFrom = null;
    if (quote) {
      price = quote.last;
      priceDay = quote.day;
      priceFrom = quote.from === 'close' ? 'close' : 'quote';
    } else if (close) {
      price = close.close;
      priceDay = close.day;
      priceFrom = 'close';
    } else if (holding.brokerValue !== undefined) {
      price = holding.brokerValue / holding.quantity;
      priceDay = holding.brokerDay ?? null;
      priceFrom = 'broker';
    }

    if (holding.brokerValue !== undefined && price !== null) {
      const byPrice = holding.quantity * price;
      // The limits allow for rounding and nothing more.
      if (byPrice < holding.brokerValue * 0.5 * (1 - 1e-12) || byPrice > holding.brokerValue * 2 * (1 + 1e-12)) {
        price = holding.brokerValue / holding.quantity;
        priceDay = holding.brokerDay ?? null;
        priceFrom = 'broker';
      }
    }

    const valueLocal = price === null ? null : holding.quantity * price;
    const costLocal = holding.cost ?? null;
    const value = valueLocal !== null && rate !== null ? valueLocal * rate : null;
    const cost = costLocal !== null && rate !== null ? costLocal * rate : null;
    const gain = value !== null && cost !== null ? value - cost : null;
    const gainLocal = valueLocal !== null && costLocal !== null ? valueLocal - costLocal : null;
    const dayChange =
      quote && quote.previous !== null && rate !== null
        ? holding.quantity * (quote.last - quote.previous) * rate
        : null;
    const dayShare = quote && quote.previous !== null && quote.previous !== 0 ? quote.last / quote.previous - 1 : null;

    holdings.push({
      symbol: holding.symbol,
      quantity: holding.quantity,
      price,
      priceDay,
      priceFrom,
      valueLocal,
      value,
      cost,
      gain,
      gainShare: gainShare(gainLocal, costLocal),
      dayChange,
      dayShare,
    });

    if (price === null) withoutPrice.push(holding.symbol);
    if (rate === null) withoutRate.push(holding.symbol);
    if (costLocal === null) withoutCost.push(holding.symbol);
    if (value !== null) totalValue += value;
    if (cost !== null) totalCost += cost;
    if (gain !== null) totalGain += gain;
    if (quote && quote.previous !== null && rate !== null && dayChange !== null) {
      dayChangeSum += dayChange;
      dayChangeCount += 1;
      previousValueSum += holding.quantity * quote.previous * rate;
    }
  }

  const dayChange = dayChangeCount > 0 ? dayChangeSum : null;
  const dayShare = dayChange !== null && previousValueSum !== 0 ? dayChange / previousValueSum : null;

  return {
    holdings,
    total: {
      value: totalValue,
      cost: totalCost,
      gain: totalGain,
      dayChange,
      dayShare,
      withoutPrice,
      withoutRate,
      withoutCost,
    },
  };
}
