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
  /** What the closes and quotes of a symbol are in. Without an entry they are in the holding's currency. */
  currencies?: Readonly<Record<string, string>>;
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

/** An entry of the map itself: a symbol can be named like something that every object has, such as `constructor`. */
export function own<T>(map: Readonly<Record<string, T | undefined>> | null | undefined, key: string): T | undefined {
  if (map == null || !Object.hasOwn(map, key)) return undefined;
  return map[key];
}

export function rateOf(currency: string, rates: ValuesInput['rates']): number | null {
  if (currency === 'USD') return 1;
  const rate = own(rates, currency);
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 && rate !== 1 ? rate : null;
}

/** Whether the prices of a symbol are in the currency in which it is held. Two listings can share a symbol. */
export function pricedIn(
  currencies: ValuesInput['currencies'],
  { symbol, currency }: Pick<Holding, 'symbol' | 'currency'>,
): boolean {
  return (own(currencies, symbol) ?? currency) === currency;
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
    const fits = pricedIn(input.currencies, holding);
    const quote = fits ? own(input.quotes, holding.symbol) : undefined;
    const close = fits ? own(input.closes, holding.symbol) : undefined;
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
    const gainShare =
      valueLocal !== null && costLocal !== null && costLocal !== 0 ? (valueLocal - costLocal) / costLocal : null;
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
      gainShare,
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
