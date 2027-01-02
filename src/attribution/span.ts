import type { SectorMembers } from '../data/members.ts';
import { bySector, type Holding } from './calculate.ts';

/** The fund of each sector, with the names that the index's members and the holdings have for it. */
export const funds = {
  XLK: ['Information Technology', 'Technology'],
  XLF: ['Financials', 'Financial Services'],
  XLV: ['Health Care', 'Healthcare'],
  XLY: ['Consumer Discretionary', 'Consumer Cyclical'],
  XLC: ['Communication Services'],
  XLI: ['Industrials'],
  XLP: ['Consumer Staples', 'Consumer Defensive'],
  XLE: ['Energy'],
  XLU: ['Utilities'],
  XLRE: ['Real Estate'],
  XLB: ['Materials', 'Basic Materials'],
} as const;

function sectorOf(name: string | null | undefined) {
  const key = name?.trim().toLowerCase();
  for (const [fund, names] of Object.entries(funds)) {
    if (names.some((alias) => alias.toLowerCase() === key)) return { fund, name: names[0] };
  }
}

export type SpanInput = {
  holdings: readonly (Holding & { kind: string })[];
  members: SectorMembers;
  sectorReturns: Readonly<Record<string, number | null>>;
  indexReturn: number;
};

/** All returns are price changes over the same span, excluding dividends. Sector returns use fund symbols. */
export function span({ holdings, members, sectorReturns, indexReturn }: SpanInput) {
  if (!Number.isFinite(indexReturn) || !members.day) return null;
  const indexWeights: Record<string, number> = {};
  const indexReturns: Record<string, number> = {};
  for (const { sector, weight } of members.rows) {
    const match = sectorOf(sector);
    if (!match || !Number.isFinite(weight) || weight < 0) return null;
    const { fund, name } = match;
    const result = sectorReturns[fund];
    if (result == null || !Number.isFinite(result)) return null;
    indexWeights[name] = (indexWeights[name] ?? 0) + weight;
    indexReturns[name] = result;
  }
  if (!Object.values(indexWeights).some((weight) => weight > 0)) return null;

  if (holdings.some(({ value }) => !Number.isFinite(value) || value < 0)) return null;
  const normalized = holdings.map((holding) => ({
    ...holding,
    sector: holding.kind === 'stock' ? (sectorOf(holding.sector)?.name ?? null) : null,
  }));
  const { portfolio, index, difference, allocation, selection, interaction, sectors, covered, leftOut } = bySector({
    holdings: normalized,
    indexWeights,
    indexReturns,
  });
  if (!covered || !Number.isFinite(difference)) return null;

  const contributions = new Map<string, number>();
  let total = 0;
  for (const { symbol, sector, value, return: result } of normalized) {
    if (!sector || result == null || !Number.isFinite(result)) continue;
    total += value;
    contributions.set(symbol, (contributions.get(symbol) ?? 0) + value * (result - index));
  }
  const stocks = Array.from(contributions, ([symbol, points]) => ({ symbol, points: points / total }));
  return {
    day: members.day,
    portfolio,
    index,
    difference,
    spyGap: indexReturn - index,
    bySectors: allocation,
    byStocks: selection + interaction,
    stocks: stocks.sort((a, b) => b.points - a.points),
    sectors: sectors.reverse(),
    covered,
    leftOut,
  };
}
