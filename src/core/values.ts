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
  previous: number;
  day: string;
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

function rateOf(currency: string, rates: ValuesInput['rates']): number | null {
  if (currency === 'USD') return 1;
  const rate = rates[currency];
  return typeof rate === 'number' ? rate : null;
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
    const quote = input.quotes?.[holding.symbol];
    const close = input.closes[holding.symbol];
    const rate = rateOf(holding.currency, input.rates);

    let price: number | null = null;
    let priceDay: string | null = null;
    let priceFrom: PriceFrom = null;
    if (quote) {
      price = quote.last;
      priceDay = quote.day;
      priceFrom = 'quote';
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
      if (byPrice < holding.brokerValue * 0.5 || byPrice > holding.brokerValue * 2) {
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
    // After the split check the shares don't fit the quote: take those that the broker's value stands for.
    let dayQuantity: number | null = holding.quantity;
    if (quote && priceFrom === 'broker') {
      dayQuantity = valueLocal !== null && quote.last !== 0 ? valueLocal / quote.last : null;
    }
    const dayChange =
      quote && rate !== null && dayQuantity !== null ? dayQuantity * (quote.last - quote.previous) * rate : null;
    const dayShare = quote && quote.previous !== 0 ? quote.last / quote.previous - 1 : null;

    holdings.push({
      symbol: holding.symbol,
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
    if (quote && rate !== null && dayQuantity !== null && dayChange !== null) {
      dayChangeSum += dayChange;
      dayChangeCount += 1;
      previousValueSum += dayQuantity * quote.previous * rate;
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
