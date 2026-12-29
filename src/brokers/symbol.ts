// IBKR product exchange listings: https://www.interactivebrokers.com/en/trading/products-exchanges.php
// SnapTrade's SDK documents instrument.exchange as an ISO 10383 MIC or exchange code.
type Market = { suffix: string; currency?: string; exchanges: readonly string[] };

const listings: readonly Market[] = [
  {
    suffix: '',
    currency: 'USD',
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
const suffixes = new Set(listings.map(({ suffix }) => suffix).filter(Boolean));

type Listing = { ticker: unknown; currency?: string | null | undefined; exchange?: unknown };

function checkedTicker(ticker: unknown) {
  if (typeof ticker !== 'string' || !ticker.trim()) throw new Error('Missing or invalid ticker');
  return ticker;
}

function hasSuffix(ticker: string) {
  const dot = ticker.lastIndexOf('.');
  return dot > 0 && dot < ticker.length - 1 && suffixes.has(ticker.slice(dot + 1));
}

function shareClass(ticker: string) {
  return ticker.replace(/^([A-Z0-9]+)[. ]([A-Z])$/, '$1-$2');
}

function baseOf(ticker: string) {
  return shareClass(hasSuffix(ticker) ? ticker.slice(0, ticker.lastIndexOf('.')) : ticker);
}

export function marketSymbol({ ticker, currency, exchange }: Listing): string {
  const name = checkedTicker(ticker);
  if (hasSuffix(name)) return name;
  const base = shareClass(name);
  const market = typeof exchange === 'string' ? byExchange.get(exchange) : undefined;
  const suffix = market ?? (typeof currency === 'string' ? byCurrency.get(currency) : undefined);
  if (suffix !== undefined) return suffix ? `${base}.${suffix}` : base;
  if (typeof currency !== 'string' || !/^[A-Z][A-Z0-9]*$/.test(currency)) {
    throw new Error('Missing or invalid listing currency');
  }
  return `${base}.${currency}`;
}

/** Within one account, records unique listing symbols and counts unknown exchange codes. */
export function reportSymbols(unknown: Map<string, number>) {
  const known = new Map<string, string | null>();
  const pending: { listing: Listing; assign: (symbol: string) => void }[] = [];

  function countExchange(exchange: unknown) {
    if (!exchange || (typeof exchange === 'string' && byExchange.has(exchange))) return;
    const code = typeof exchange === 'string' && /^[A-Z0-9][A-Z0-9_.-]{0,31}$/.test(exchange) ? exchange : 'unknown';
    unknown.set(code, (unknown.get(code) ?? 0) + 1);
  }

  function resolve(listing: Listing): string {
    const ticker = checkedTicker(listing.ticker);
    countExchange(listing.exchange);
    const symbol = marketSymbol(listing);
    const base = baseOf(ticker);
    const previous = known.get(base);
    known.set(base, previous === undefined || previous === symbol ? symbol : null);
    return symbol;
  }

  /** Rows such as dividends may name no exchange; wait for every listing in the report first. */
  function defer(listing: Listing, assign: (symbol: string) => void) {
    const ticker = checkedTicker(listing.ticker);
    if (!listing.exchange && !hasSuffix(ticker)) pending.push({ listing, assign });
    else assign(resolve(listing));
  }

  function finish() {
    for (const { listing, assign } of pending.splice(0)) {
      const ticker = checkedTicker(listing.ticker);
      const match = known.get(baseOf(ticker));
      assign(match ?? marketSymbol(listing));
    }
  }

  return { resolve, defer, finish };
}
