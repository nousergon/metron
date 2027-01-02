/** Every open lot in dollars, with its gain or loss and the accounts left out of tax. */
import type { Term } from '../core/lots.ts';
import { type RatesByDay, rateOn } from './dollars.ts';
import { openLots } from './sale.ts';

export type LotInDollars = {
  account: string;
  symbol: string;
  acquired: string | null;
  quantity: number;
  costPerShare: number | null;
  currency: string;
};

export type WithoutHistory = { account: string; symbol: string; value: number; cost: number };

export type OpenInDollarsInput = {
  lots: readonly LotInDollars[];
  taxableAccounts: readonly string[];
  prices: Readonly<Record<string, number>>;
  ratesByDay: RatesByDay;
  day: string;
  withoutHistory: readonly WithoutHistory[];
  /** With it, only a lot that is held in its own currency has a price: another listing has another one. */
  held?: readonly { account: string; symbol: string; currency: string }[];
};

export type OpenLotInDollars = {
  account: string;
  symbol: string;
  acquired: string | null;
  quantity: number;
  term: Term;
  cost: number | null;
  value: number | null;
  gain: number | null;
  loss: number | null;
};

export type OpenInDollars = {
  lots: OpenLotInDollars[];
  shortTerm: number;
  longTerm: number;
  losses: number;
  withoutCost: number;
  withoutPrice: number;
  withoutRate: number;
  byLot: number;
  notByLot: { account: string; symbol: string; gain: number }[];
  total: number;
  accountsLeftOut: number;
};

/** The input is not changed. A lot without a cost, a price or a rate has no gain, never zero. */
export function openInDollars({
  lots,
  taxableAccounts,
  prices,
  ratesByDay,
  day,
  withoutHistory,
  held,
}: OpenInDollarsInput): OpenInDollars {
  const taxable = new Set(taxableAccounts);
  const leftOut = new Set<string>();
  const rows: OpenLotInDollars[] = [];
  let withoutCost = 0;
  let withoutPrice = 0;
  let withoutRate = 0;

  for (const lot of lots) {
    if (!taxable.has(lot.account)) {
      leftOut.add(lot.account);
      continue;
    }
    const listed =
      held === undefined ||
      held.some((one) => one.account === lot.account && one.symbol === lot.symbol && one.currency === lot.currency);
    const price = listed && Object.hasOwn(prices, lot.symbol) ? prices[lot.symbol] : undefined;
    const costRate =
      lot.acquired === null ? (lot.currency === 'USD' ? 1 : null) : rateOn(ratesByDay, lot.currency, lot.acquired);
    const valueRate = rateOn(ratesByDay, lot.currency, day);
    const costPerShare = lot.costPerShare === null || costRate === null ? null : lot.costPerShare * costRate;
    const priceInDollars = price === undefined || valueRate === null ? null : price * valueRate;

    let missing: 'cost' | 'price' | 'rate' | null = null;
    if (lot.costPerShare === null) missing = 'cost';
    else if (price === undefined) missing = 'price';
    else if (costRate === null || valueRate === null) missing = 'rate';

    const open = openLots({
      lots: [{ acquired: lot.acquired, quantity: lot.quantity, costPerShare }],
      price: priceInDollars ?? 0,
      day,
    });
    const one = open.lots[0] as (typeof open.lots)[number];
    const cost = costPerShare === null ? null : one.cost;
    const value = priceInDollars === null ? null : one.value;
    const gain = missing === null ? one.gain : null;
    const loss = gain === null ? null : one.loss;

    rows.push({
      account: lot.account,
      symbol: lot.symbol,
      acquired: lot.acquired,
      quantity: lot.quantity,
      term: one.term,
      cost,
      value,
      gain,
      loss,
    });
    if (missing === 'cost') withoutCost += 1;
    else if (missing === 'price') withoutPrice += 1;
    else if (missing === 'rate') withoutRate += 1;
  }

  let shortTerm = 0;
  let longTerm = 0;
  let losses = 0;
  for (const row of rows) {
    if (row.gain !== null) {
      if (row.term === 'long') longTerm += row.gain;
      else shortTerm += row.gain;
    }
    if (row.loss !== null) losses += row.loss;
  }

  const notByLot: OpenInDollars['notByLot'] = [];
  for (const holding of withoutHistory) {
    if (!taxable.has(holding.account)) {
      leftOut.add(holding.account);
      continue;
    }
    notByLot.push({ account: holding.account, symbol: holding.symbol, gain: holding.value - holding.cost });
  }

  const byLot = shortTerm + longTerm;
  const total = byLot + notByLot.reduce((sum, one) => sum + one.gain, 0);
  return {
    lots: rows,
    shortTerm,
    longTerm,
    losses,
    withoutCost,
    withoutPrice,
    withoutRate,
    byLot,
    notByLot,
    total,
    accountsLeftOut: leftOut.size,
  };
}
