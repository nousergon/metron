// IBKR product exchange listings: https://www.interactivebrokers.com/en/trading/products-exchanges.php
// SnapTrade's SDK documents instrument.exchange as an ISO 10383 MIC or exchange code.
const listings = [
  {
    suffix: '',
    exchanges: [
      'NYSE',
      'XNYS',
      'NASDAQ',
      'XNAS',
      'XNGS',
      'XNMS',
      'XNCM',
      'ARCA',
      'ARCX',
      'AMEX',
      'NYSEAMER',
      'XASE',
      'BATS',
      'IEX',
      'IEXG',
    ],
  },
  { suffix: 'HK', currency: 'HKD', exchanges: ['SEHK', 'XHKG'] },
  { suffix: 'L', currency: 'GBP', exchanges: ['LSE', 'LSEETF', 'XLON'] },
  { suffix: 'TO', currency: 'CAD', exchanges: ['TSE', 'XTSE'] },
  { suffix: 'AX', currency: 'AUD', exchanges: ['ASX', 'XASX'] },
  { suffix: 'T', currency: 'JPY', exchanges: ['TSEJ', 'XTKS'] },
  { suffix: 'SI', currency: 'SGD', exchanges: ['SGX', 'SGX-ST', 'XSES'] },
  { suffix: 'SW', currency: 'CHF', exchanges: ['EBS', 'XSWX'] },
  { suffix: 'ST', currency: 'SEK', exchanges: ['SFB', 'XSTO'] },
  { suffix: 'DE', exchanges: ['IBIS', 'IBIS2', 'XETR'] },
  { suffix: 'PA', exchanges: ['SBF', 'XPAR'] },
  { suffix: 'AS', exchanges: ['AEB', 'XAMS'] },
  { suffix: 'MI', exchanges: ['BVME', 'BVME.ETF', 'XMIL'] },
  { suffix: 'MC', exchanges: ['BM', 'XMAD'] },
];

const byExchange = new Map(
  listings.flatMap(({ suffix, exchanges }) => exchanges.map((code) => [code, suffix] as const)),
);
const byCurrency = new Map(listings.flatMap(({ suffix, currency }) => (currency ? [[currency, suffix] as const] : [])));
const suffixes = new Set(listings.map(({ suffix }) => suffix));

type Listing = {
  ticker: unknown;
  currency?: string | null | undefined;
  exchange?: unknown;
  settlement?: string | undefined;
};

function checkedTicker(ticker: unknown) {
  if (typeof ticker !== 'string' || !ticker.trim()) throw new Error('Missing or invalid ticker');
  return ticker;
}

function hasSuffix(ticker: string) {
  const dot = ticker.lastIndexOf('.');
  return dot > 0 && dot < ticker.length - 1 && suffixes.has(ticker.slice(dot + 1));
}

export function needsDividendListing(ticker: unknown, exchange: unknown) {
  return !exchange && typeof ticker === 'string' && !hasSuffix(ticker);
}

function shareClass(ticker: string) {
  return ticker.replace(/^([A-Z][A-Z0-9]*)[. ]([A-Z])$/, '$1-$2');
}

export function marketSymbol(listing: Listing): string {
  const { exchange } = listing;
  const ticker = checkedTicker(listing.ticker);
  if (hasSuffix(ticker)) return ticker;
  const base = shareClass(ticker);
  // USD settlement alone says nothing about the market where the share trades.
  const market = typeof exchange === 'string' ? byExchange.get(exchange) : undefined;
  const currency = listing.currency ?? (market === undefined ? listing.settlement : undefined);
  if (currency === 'USD') return base;
  const suffix = market ?? byCurrency.get(currency ?? '');
  if (suffix !== undefined) return suffix ? `${base}.${suffix}` : base;
  if (!currency || !/^[A-Z][A-Z0-9]*$/.test(currency)) throw new Error('Missing or invalid listing currency');
  return `${base}.${currency}`;
}

/** Within one account, only a uniquely identified listing can lend its symbol to a dividend. */
export function reportSymbols(unknown: Map<string, number>) {
  const known = new Map<string, string | null>();
  return (listing: Listing, kind?: 'listing' | 'dividend') => {
    const { exchange } = listing;
    const ticker = checkedTicker(listing.ticker);
    const suffixed = hasSuffix(ticker);
    const base = shareClass(suffixed ? ticker.slice(0, ticker.lastIndexOf('.')) : ticker);
    const mapped = typeof exchange === 'string' && byExchange.has(exchange);
    if (exchange && !mapped) {
      const code = typeof exchange === 'string' && /^[A-Z0-9][A-Z0-9_.-]{0,31}$/.test(exchange) ? exchange : 'unknown';
      unknown.set(code, (unknown.get(code) ?? 0) + 1);
    }
    if (kind === 'dividend' && needsDividendListing(ticker, exchange)) {
      const match = known.get(base);
      if (match) return match;
    }
    const symbol = marketSymbol(listing);
    if (kind === 'listing' || suffixed || mapped) {
      const previous = known.get(base);
      known.set(base, previous === undefined || previous === symbol ? symbol : null);
    }
    return symbol;
  };
}
