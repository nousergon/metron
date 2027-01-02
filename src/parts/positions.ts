import { stale } from '../core/old.ts';
import type { PricesNowInput, PricesNowResult } from '../core/prices-now.ts';
import { trading } from '../core/trading.ts';
import { type Holding, type HoldingValue, own, rateOf, type ValuesInput, values } from '../core/values.ts';
import { type Column, figure, type Row, ratio, sumFigure, zeroCost } from './figures.ts';

/** The evenings of each account: those that all share, and all that were recorded where that is more. */
export type Evenings<T> = { accounts: Record<string, readonly T[]>; recorded?: Record<string, readonly T[]> };
export type Security = Holding & { kind?: string; name?: string | undefined };

export const marketDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', dateStyle: 'short' });

export function heading(
  groups: readonly { columns: readonly Column[] }[],
  name: string,
  rows: readonly Row[],
  previous: number | null,
  sameSymbol = false,
): Row {
  const result = { name, value: sumFigure(rows) };
  for (const column of new Set(groups.flatMap((group) => group.columns))) {
    Object.assign(result, column.aggregate?.(rows, previous, sameSymbol));
  }
  return result;
}

export function isDay(day: string | undefined): day is string {
  if (!day) return false;
  const time = Date.parse(day);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}

/** The day of an account's shares, if the market has had more than one close since. */
export function staleShares(
  { tradingDays, sharesAsOf }: { tradingDays: readonly string[]; sharesAsOf: Record<string, string> },
  today: string,
) {
  const days = tradingDays.filter(isDay);
  return (account: string) => {
    const day = own(sharesAsOf, account);
    return isDay(day) && stale(day, days, today) ? day : undefined;
  };
}

type Lot = { symbol: string; currency: string; acquired: string | null; quantity: number };

function ofHolding(open: readonly Lot[], held: Holding | undefined, today: string): Row['lots'] {
  const lots = open.filter((one) => one.symbol === held?.symbol && one.currency === held.currency);
  const known = lots.filter((one): one is Lot & { acquired: string } => one.acquired !== null);
  const [oldest] = known.map((one) => one.acquired).sort();
  if (oldest === undefined) return undefined;
  const age = (day: string) => (Date.parse(today) - Date.parse(day)) / 86_400_000;
  return {
    oldest,
    shares: known.reduce((sum, one) => sum + one.quantity, 0),
    days: known.reduce((sum, one) => sum + one.quantity * age(one.acquired), 0),
  };
}

export function valuation(
  market: PricesNowInput & Pick<ValuesInput, 'closes' | 'rates'>,
  { prices, day }: PricesNowResult,
) {
  const { closes, rates } = market;
  const today = marketDate.format(new Date(market.now));

  const bySecurity = new Map<string, ReturnType<typeof trading>>();
  const benchmark = market.indexHistory ?? market.histories?.SPY ?? [];

  /** Why the value of a holding doesn't come from a quote of the day of the prices, or null if it does. */
  function whyNotLive({ symbol, price, priceDay, priceFrom }: HoldingValue, rate: number | null) {
    if (price === null) return 'No price.';
    if (rate === null) return 'No exchange rate, so no value in dollars.';
    if (priceFrom === 'broker') return `The broker’s value${priceDay ? ` of ${priceDay}` : ''}.`;
    if (priceFrom === 'close') return `No quote, so the close of ${priceDay}.`;
    if (priceDay !== day) return `The quote is of ${priceDay}.`;
    return own(market.quotes, symbol)?.suspect ? 'The quote is doubtful.' : null;
  }

  function securityRows(held: readonly Security[], fallback = closes): Row[] {
    const { holdings: valued } = values({ holdings: held, closes: fallback, rates, quotes: prices });
    return held.map((holding, index) => {
      const one = valued[index];
      if (!one) throw new Error('Missing valuation');
      const rate = rateOf(holding.currency, rates);
      const broker = one.priceFrom === 'broker';
      const price = !broker && day && one.priceDay === day ? prices[one.symbol] : undefined;
      const rows = market.histories?.[one.symbol] ?? [];
      if (!bySecurity.has(one.symbol)) bySecurity.set(one.symbol, trading({ history: rows, index: benchmark }));
      const before = one.value !== null && one.dayChange !== null ? one.value - one.dayChange : null;
      const overnight =
        before !== null && price?.sinceOpen != null && price.overnight !== null ? price.overnight * before : null;
      const notes = [];
      if (broker) notes.push('Broker price');
      if (day && one.priceFrom && one.priceDay !== day) notes.push(one.priceDay ?? 'Unknown price date');
      if (one.priceFrom === 'quote' && market.quotes?.[one.symbol]?.suspect) notes.push('Suspect quote');
      const priceReason = Number.isFinite(one.price) ? 'Exchange rate unavailable.' : 'Price unavailable.';
      const gainReason = Number.isFinite(one.value) ? 'Cost unavailable.' : priceReason;
      return {
        name: one.symbol,
        trading: bySecurity.get(one.symbol),
        closeDay: rows.at(-1)?.day,
        description: holding.name,
        kind: holding.kind,
        localPrice: one.price,
        price: figure(one.price !== null && rate !== null ? one.price * rate : null, priceReason),
        note: notes.join(', '),
        notLive: whyNotLive(one, rate),
        dayChange: figure(price ? one.dayChange : null, 'Day change unavailable.'),
        dayShare: figure(price ? one.dayShare : null, 'Day change unavailable.'),
        overnight: figure(price?.overnight, 'Change before opening unavailable.'),
        sinceOpen: figure(price?.sinceOpen, 'Change since opening unavailable.'),
        overnightDollars: figure(overnight, 'Change before opening unavailable.'),
        sinceOpenDollars: figure(
          overnight !== null && one.dayChange !== null ? one.dayChange - overnight : null,
          'Change since opening unavailable.',
        ),
        before: overnight !== null && before !== null ? before : undefined,
        value: figure(one.value, priceReason),
        gain: figure(one.gain, gainReason),
        share: figure(one.gainShare, one.cost === 0 ? zeroCost : gainReason),
        shares: figure(one.quantity, 'Shares unavailable.'),
        cost: figure(one.cost, 'Cost unavailable in dollars.'),
      };
    });
  }

  function byAccountRows(
    holdings: readonly (Security & { account: string })[],
    { accounts: shared, recorded = shared }: Evenings<{ cash: number | null }>,
    freshness?: Parameters<typeof staleShares>[0],
    lots: Readonly<Record<string, { open: readonly Lot[] }>> = {},
  ) {
    const staleDay = freshness && staleShares(freshness, today);
    const byAccount = Map.groupBy(holdings, (one) => one.account);
    const accounts = new Set([...Object.keys(recorded), ...byAccount.keys()]);
    return [...accounts].map((account) => {
      const held = byAccount.get(account) ?? [];
      const open = own(lots, account)?.open ?? [];
      const rows: Row[] = securityRows(held).map((row, i) => ({ ...row, lots: ofHolding(open, held[i], today) }));
      const evenings = Object.hasOwn(recorded, account) ? recorded[account] : undefined;
      rows.push({ name: 'Cash', value: figure(evenings?.at(-1)?.cash, 'Cash unavailable for the last evening.') });
      const day = staleDay?.(account);
      // Only a complete list, which has a day, says that an account holds nothing.
      const sharesKnown = held.length > 0 || !freshness || own(freshness.sharesAsOf, account) !== undefined;
      return { account, rows, stale: day && `Stale shares as of ${day}`, sharesKnown };
    });
  }
  return { today, securityRows, byAccountRows };
}

export function weight(row: Row, total: Row) {
  return figure(ratio(row.value, total.value), 'Value or total unavailable, or total is zero.');
}
