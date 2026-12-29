const suffixes = new Map([
  ['NYSE', ''],
  ['NASDAQ', ''],
  ['ARCA', ''],
  ['AMEX', ''],
  ['BATS', ''],
  ['IEX', ''],
  ['PINK', ''],
  ['SEHK', '.HK'],
  ['LSE', '.L'],
  ['LSEETF', '.L'],
  ['TSE', '.TO'],
  ['ASX', '.AX'],
  ['TSEJ', '.T'],
  ['SGX', '.SI'],
  ['EBS', '.SW'],
  ['SFB', '.ST'],
  ['IBIS', '.DE'],
  ['IBIS2', '.DE'],
  ['SBF', '.PA'],
  ['AEB', '.AS'],
  ['BVME', '.MI'],
  ['BVME.ETF', '.MI'],
  ['BM', '.MC'],
]);

const yahooSuffixes = new Set(suffixes.values());

/** Names a SnapTrade share class the way Yahoo and the collector name it. */
export function yahooSymbol(symbol: string): string {
  const dot = symbol.lastIndexOf('.');
  if (dot === -1) return symbol;
  const ending = symbol.slice(dot);
  return yahooSuffixes.has(ending) ? symbol.slice(0, dot).replaceAll('.', '-') + ending : symbol.replaceAll('.', '-');
}

/** Names a Flex stock listing the way the collector names it. */
export function marketSymbol(ticker: string, exchange = ''): string {
  const name = exchange === 'SEHK' && /^\d+$/.test(ticker) ? ticker.padStart(4, '0') : ticker.replace(/[ .]/g, '-');
  return name + (suffixes.get(exchange) ?? `.${exchange || 'UNKNOWN'}`);
}
