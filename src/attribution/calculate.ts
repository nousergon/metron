export type Holding = {
  symbol: string;
  value: number;
  sector?: string | null;
  return?: number | null;
};

export type SectorInput = {
  holdings: readonly Holding[];
  indexWeights: Readonly<Record<string, number>>;
  indexReturns: Readonly<Record<string, number>>;
};

export type SectorResult = {
  portfolio: number;
  index: number;
  difference: number;
  allocation: number;
  selection: number;
  interaction: number;
  sectors: Array<{
    sector: string;
    allocation: number;
    selection: number;
    interaction: number;
    total: number;
    /** Our part of the covered value and the index's, and their returns. Null where one of them has nothing. */
    ours: number;
    theirs: number;
    ourReturn: number | null;
    theirReturn: number | null;
  }>;
  covered: number;
  leftOut: string[];
};

export type HoldingInput = {
  ourWeights: Readonly<Record<string, number>>;
  indexWeights: Readonly<Record<string, number>>;
  returns: Readonly<Record<string, number | null | undefined>>;
};

export type HoldingResult = {
  names: Array<{
    symbol: string;
    ours: number;
    index: number;
    difference: number;
  }>;
  withoutReturn: string[];
  sum: number;
};

type ValidHolding = {
  symbol: string;
  value: number;
  sector: string;
  return: number;
};

function sectorName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  return name.length > 0 && name !== 'Unknown' ? value : undefined;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Splits the difference to the index into allocation, selection and interaction for each sector. */
export function bySector(input: SectorInput): SectorResult {
  const valid: ValidHolding[] = [];
  const leftOut: string[] = [];
  let totalValue = 0;
  let validValue = 0;

  for (const holding of input.holdings) {
    totalValue += holding.value;
    const sector = sectorName(holding.sector);
    if (sector === undefined || !finite(holding.return)) {
      leftOut.push(holding.symbol);
      continue;
    }
    valid.push({ symbol: holding.symbol, value: holding.value, sector, return: holding.return });
    validValue += holding.value;
  }

  const held = new Map<string, { value: number; weighted: number }>();
  let portfolioValue = 0;
  for (const holding of valid) {
    const one = held.get(holding.sector) ?? { value: 0, weighted: 0 };
    one.value += holding.value;
    one.weighted += holding.value * holding.return;
    held.set(holding.sector, one);
    portfolioValue += holding.value * holding.return;
  }

  const portfolio = validValue === 0 ? 0 : portfolioValue / validValue;
  const covered = totalValue === 0 ? 0 : validValue / totalValue;

  const indexEntries = Object.entries(input.indexWeights);
  const totalIndexWeight = indexEntries.reduce((sum, [, weight]) => sum + weight, 0);
  const indexWeights = new Map<string, number>();
  for (const [sector, weight] of indexEntries) {
    indexWeights.set(sector, totalIndexWeight === 0 ? 0 : weight / totalIndexWeight);
  }

  const index = indexEntries.reduce((sum, [sector]) => {
    const weight = indexWeights.get(sector) ?? 0;
    const indexReturn = input.indexReturns[sector];
    return sum + weight * (finite(indexReturn) ? indexReturn : 0);
  }, 0);

  const sectors = [...new Set([...held.keys(), ...indexWeights.keys()])].map((sector) => {
    const own = held.get(sector);
    const p = own !== undefined && validValue !== 0 ? own.value / validValue : 0;
    const b = indexWeights.get(sector) ?? 0;
    const indexReturn = input.indexReturns[sector];
    const rb = indexWeights.has(sector) && finite(indexReturn) ? indexReturn : index;
    const rp = own !== undefined && own.value !== 0 ? own.weighted / own.value : rb;

    const allocation = (p - b) * (rb - index);
    const selection = b * (rp - rb);
    const interaction = (p - b) * (rp - rb);
    return {
      sector,
      allocation,
      selection,
      interaction,
      total: allocation + selection + interaction,
      ours: p,
      theirs: b,
      ourReturn: own !== undefined && own.value !== 0 ? rp : null,
      theirReturn: b > 0 ? rb : null,
    };
  });

  sectors.sort((a, b) => a.total - b.total);

  return {
    portfolio,
    index,
    difference: portfolio - index,
    allocation: sectors.reduce((sum, one) => sum + one.allocation, 0),
    selection: sectors.reduce((sum, one) => sum + one.selection, 0),
    interaction: sectors.reduce((sum, one) => sum + one.interaction, 0),
    sectors,
    covered,
    leftOut,
  };
}

/** Splits the difference to the index into each holding's part. */
export function byHolding(input: HoldingInput): HoldingResult {
  const symbols: string[] = [];
  const seen = new Set<string>();
  for (const symbol of [...Object.keys(input.ourWeights), ...Object.keys(input.indexWeights)]) {
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    symbols.push(symbol);
  }

  const names: HoldingResult['names'] = [];
  const withoutReturn: string[] = [];
  for (const symbol of symbols) {
    const result = input.returns[symbol];
    if (!finite(result)) {
      withoutReturn.push(symbol);
      continue;
    }
    const ours = (input.ourWeights[symbol] ?? 0) * result;
    const index = (input.indexWeights[symbol] ?? 0) * result;
    names.push({ symbol, ours, index, difference: ours - index });
  }

  names.sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference));
  const sum = names.reduce((total, one) => total + one.difference, 0);

  return { names, withoutReturn, sum };
}
