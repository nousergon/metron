/** What the programs that collect prices learn from the holdings. The names are theirs, and they read this form. */
export type HeldSymbols = {
  holdings: { yf_symbol: string; currency: string }[];
  /** Without USD, which needs no rate. */
  currencies: string[];
  /** Without the ending of a foreign exchange. */
  tickers: string[];
};

function sorted(values: Iterable<string>) {
  return [...new Set(values)].sort();
}

const symbols = (holdings: readonly { symbol: string }[]) => new Set(holdings.map((one) => one.symbol)).size;

/** Every symbol that is held, once for each currency, and how many symbols no price file can be named after. */
export function heldSymbols(holdings: readonly { symbol: string; quantity: number; currency: string }[]) {
  const held = holdings.filter((one) => one.quantity !== 0);
  const named = held.filter((one) => !/[\s/\\]/.test(one.symbol));
  const list: HeldSymbols = {
    holdings: sorted(named.map(({ symbol, currency }) => JSON.stringify([symbol, currency])))
      .map((one): [string, string] => JSON.parse(one))
      .map(([yf_symbol, currency]) => ({ yf_symbol, currency })),
    // A bond has no price file, but its value needs the rate all the same.
    currencies: sorted(held.map((one) => one.currency)).filter((one) => one !== 'USD'),
    tickers: sorted(named.map(({ symbol }) => symbol.replace(/\.[A-Z]{1,2}$/, ''))),
  };
  return { list, leftOut: symbols(held) - symbols(named) };
}
