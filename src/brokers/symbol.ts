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
  { suffix: 'TO', currency: 'CAD', exchanges: ['TSE', 'TSX', 'XTSE'] },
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

export type Listing = { ticker: unknown; currency?: string | null | undefined; exchange?: unknown };
export type SymbolRequest = Listing & {
  payment?: string | null | undefined;
  key?: string | null | undefined;
  listing?: boolean;
  candidate?: boolean;
};

function checkedTicker(ticker: unknown) {
  if (typeof ticker !== 'string' || !ticker.trim()) throw new Error('Missing or invalid ticker');
  return ticker;
}

function hasSuffix(ticker: string) {
  const dot = ticker.lastIndexOf('.');
  return dot > 0 && dot < ticker.length - 1 && suffixes.has(ticker.slice(dot + 1));
}

function shareClass(ticker: string) {
  return ticker.replace(/^([A-Z0-9]+)[. ]([A-Z0-9]+)$/, '$1-$2');
}

function baseOf(ticker: string) {
  return shareClass(hasSuffix(ticker) ? ticker.slice(0, ticker.lastIndexOf('.')) : ticker);
}

function nonEmpty(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function currencyOf(value: unknown) {
  return typeof value === 'string' ? value : undefined;
}

function exchangeOf(value: unknown) {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function marketSymbol({ ticker, currency, exchange }: Listing): string {
  const name = checkedTicker(ticker);
  if (hasSuffix(name)) return name;
  const base = shareClass(name);
  if (currency === 'USD') return base;
  const suffix =
    (typeof exchange === 'string' ? byExchange.get(exchange) : undefined) ??
    (typeof currency === 'string' ? byCurrency.get(currency) : undefined);
  if (suffix !== undefined) return suffix ? `${base}.${suffix}` : base;
  if (typeof currency !== 'string' || !/^[A-Z][A-Z0-9]*$/.test(currency)) {
    throw new Error('Missing or invalid listing currency');
  }
  return `${base}.${currency}`;
}

type Fact = { symbol: string; exchange?: string | undefined; currency?: string | undefined };

/** Within one account, records each listing once and lets rows without an exchange inherit it. */
export function reportSymbols() {
  const rows: SymbolRequest[] = [];
  const exchanges = new Map<string, number>();
  const factsByKey = new Map<string, Fact[]>();
  const factsByBase = new Map<string, Fact[]>();
  const weakByKey = new Map<string, Set<string>>();
  const weakByBase = new Map<string, Set<string>>();
  let prepared = false;

  function addFact(map: Map<string, Fact[]>, name: string, fact: Fact) {
    const facts = map.get(name);
    if (facts) facts.push(fact);
    else map.set(name, [fact]);
  }

  function addWeak(map: Map<string, Set<string>>, name: string, symbol: string) {
    const symbols = map.get(name);
    if (symbols) symbols.add(symbol);
    else map.set(name, new Set([symbol]));
  }

  function compatibleFact(ticker: string, currency: string | undefined, facts: readonly Fact[]) {
    const compatible = new Map<string, Fact>();
    for (const fact of facts) {
      if (fact.exchange === undefined) continue;
      if (fact.currency !== undefined && currency !== undefined && fact.currency !== currency) continue;
      if (fact.currency === undefined || currency === undefined) {
        let implied: string;
        try {
          implied = marketSymbol({ ticker, currency, exchange: fact.exchange });
        } catch {
          continue;
        }
        if (implied !== fact.symbol) continue;
      }
      compatible.set(fact.symbol, fact);
    }
    return compatible.size === 1 ? [...compatible.values()][0] : undefined;
  }

  function prepare() {
    if (prepared) return;
    prepared = true;
    const listing: {
      key: string;
      base: string;
      ticker: string;
      exchange: string;
      currency: string | undefined;
      payment: string | undefined;
    }[] = [];
    const activity: {
      key: string;
      base: string;
      ticker: string;
      exchange: string;
      currency: string | undefined;
      payment: string | undefined;
    }[] = [];
    const pending: {
      key: string;
      base: string;
      ticker: string;
      currency: string | undefined;
      payment: string | undefined;
    }[] = [];
    for (const row of rows) {
      let ticker: string;
      let base: string;
      try {
        ticker = checkedTicker(row.ticker);
        base = baseOf(ticker);
      } catch {
        continue;
      }
      const key = nonEmpty(row.key) ?? base;
      const exchange = exchangeOf(row.exchange);
      const currency = currencyOf(row.currency);
      const payment = currencyOf(row.payment);
      if (hasSuffix(ticker)) {
        addFact(factsByKey, key, { symbol: ticker, exchange, currency });
        addFact(factsByBase, base, { symbol: ticker, exchange, currency });
      } else if (exchange !== undefined) {
        const item = { key, base, ticker, exchange, currency, payment };
        if (row.listing) listing.push(item);
        else activity.push(item);
      } else if (row.listing) {
        pending.push({ key, base, ticker, currency, payment });
      } else if (row.candidate) {
        try {
          const symbol = marketSymbol({ ticker, currency: currency ?? payment });
          addWeak(weakByKey, key, symbol);
          addWeak(weakByBase, base, symbol);
        } catch {
          // Resolution reports the bad row; it cannot describe a listing.
        }
      }
    }
    const factOf = (row: {
      ticker: string;
      exchange: string;
      currency: string | undefined;
      payment: string | undefined;
    }) =>
      row.currency !== undefined
        ? marketSymbol({ ticker: row.ticker, currency: row.currency, exchange: row.exchange })
        : byExchange.has(row.exchange)
          ? marketSymbol({ ticker: row.ticker, exchange: row.exchange })
          : marketSymbol({ ticker: row.ticker, currency: row.payment, exchange: row.exchange });
    for (const row of listing) {
      try {
        const fact = { symbol: factOf(row), exchange: row.exchange, currency: row.currency };
        addFact(factsByKey, row.key, fact);
        addFact(factsByBase, row.base, fact);
      } catch {
        // Resolution reports the bad row; it cannot describe a listing.
      }
    }
    for (const row of activity) {
      try {
        const known = factsFor(row.key, row.base).filter(
          (fact) => fact.exchange === row.exchange && fact.currency !== undefined,
        );
        const knownSymbol = only(new Set(known.map(({ symbol }) => symbol)));
        const symbol = row.currency === undefined && knownSymbol !== undefined ? knownSymbol : factOf(row);
        const fact = { symbol, exchange: row.exchange, currency: row.currency };
        addFact(factsByKey, row.key, fact);
        addFact(factsByBase, row.base, fact);
      } catch {
        // Resolution reports the bad row; it cannot describe a listing.
      }
    }
    for (const row of pending) {
      const facts = factsFor(row.key, row.base);
      const match = compatibleFact(row.ticker, row.currency, facts);
      if (match) {
        const fact = { symbol: match.symbol, exchange: match.exchange, currency: row.currency };
        addFact(factsByKey, row.key, fact);
        addFact(factsByBase, row.base, fact);
        continue;
      }
      try {
        const symbol = marketSymbol({ ticker: row.ticker, currency: row.currency ?? row.payment });
        const fact = { symbol, currency: row.currency ?? row.payment };
        addFact(factsByKey, row.key, fact);
        addFact(factsByBase, row.base, fact);
      } catch {
        // Resolution reports the bad row; it cannot describe a listing.
      }
    }
  }

  function factsFor(key: string, base: string) {
    return [...(factsByKey.get(key) ?? []), ...(factsByBase.get(base) ?? [])];
  }

  function uniqueSymbols(facts: readonly Fact[]) {
    return new Set(facts.map(({ symbol }) => symbol));
  }

  function only(symbols: ReadonlySet<string> | undefined) {
    if (symbols?.size !== 1) return undefined;
    return symbols.values().next().value;
  }

  function resolve(row: SymbolRequest): string {
    prepare();
    const ticker = checkedTicker(row.ticker);
    if (hasSuffix(ticker)) return ticker;
    const base = baseOf(ticker);
    const key = nonEmpty(row.key) ?? base;
    const exchange = exchangeOf(row.exchange);
    const currency = currencyOf(row.currency);
    const payment = currencyOf(row.payment);
    const own = () => {
      if (exchange !== undefined) {
        if (currency !== undefined) return marketSymbol({ ticker, currency, exchange });
        if (byExchange.has(exchange)) return marketSymbol({ ticker, exchange });
        return marketSymbol({ ticker, currency: payment, exchange });
      }
      return marketSymbol({ ticker, currency: currency ?? payment });
    };

    if (exchange !== undefined) {
      const match = only(uniqueSymbols(factsFor(key, base).filter((fact) => fact.exchange === exchange)));
      if (match !== undefined) return match;
      return own();
    }

    if (row.listing) {
      const match = compatibleFact(ticker, currency, factsFor(key, base));
      if (match) return match.symbol;
      return own();
    }

    const keyFacts = uniqueSymbols(factsByKey.get(key) ?? []);
    const candidates = keyFacts.size ? keyFacts : uniqueSymbols(factsByBase.get(base) ?? []);
    const candidate = only(candidates);
    if (candidate !== undefined) return candidate;
    if (candidates.size > 1) return own();

    const keyWeak = weakByKey.get(key);
    const weak = keyWeak?.size ? keyWeak : weakByBase.get(base);
    const weakSymbol = only(weak);
    if (weakSymbol !== undefined) return weakSymbol;
    return own();
  }

  function countExchange(exchange: unknown) {
    if (!exchange || (typeof exchange === 'string' && byExchange.has(exchange))) return;
    const code = typeof exchange === 'string' && /^[A-Z0-9][A-Z0-9_.-]{0,31}$/.test(exchange) ? exchange : 'unknown';
    exchanges.set(code, (exchanges.get(code) ?? 0) + 1);
  }

  function note(row: SymbolRequest) {
    rows.push(row);
  }

  return { countExchange, note, resolve, unknownExchanges: () => exchanges };
}
