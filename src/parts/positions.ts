import type { PricesNowInput, PricesNowResult } from '../core/prices-now.ts';
import { trading } from '../core/trading.ts';
import { type Holding, rateOf, type ValuesInput, values } from '../core/values.ts';
import type { sample } from '../data/sample.ts';
import { type Column, figure, type Row, ratio, sumFigure, zeroCost } from './figures.ts';
import type { Query } from './table-address.ts';

export function selected({ holdings, history }: Pick<typeof sample, 'holdings' | 'history'>, query: Query) {
  const choice = query.account;
  if (choice === undefined) return { holdings, history };
  const accounts = new Set(typeof choice === 'string' ? [choice] : choice);
  return {
    holdings: holdings.filter((one) => accounts.has(one.account)),
    history: {
      ...history,
      accounts: Object.fromEntries(Object.entries(history.accounts).filter(([name]) => accounts.has(name))),
      transactions: history.transactions.filter((one) => accounts.has(one.account)),
    },
  };
}

export type Security = Holding & { kind?: string; name?: string | undefined };

const marketDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', dateStyle: 'short' });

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

export function valuation(
  market: PricesNowInput & Pick<ValuesInput, 'closes' | 'rates'>,
  { prices, day }: PricesNowResult,
) {
  const { closes, rates } = market;
  const today = marketDate.format(new Date(market.now));

  const bySecurity = new Map<string, ReturnType<typeof trading>>();
  const benchmark = market.indexHistory ?? market.histories?.SPY ?? [];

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
        dayChange: figure(price ? one.dayChange : null, 'Day change unavailable.'),
        dayShare: figure(price ? one.dayShare : null, 'Day change unavailable.'),
        overnight: figure(price?.overnight, 'Change before opening unavailable.'),
        sinceOpen: figure(price?.sinceOpen, 'Change since opening unavailable.'),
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
    history: { accounts: Record<string, readonly { cash: number | null }[]> },
    freshness?: { tradingDays: readonly string[]; sharesAsOf: Record<string, string> },
  ) {
    const staleThrough = [...new Set(freshness?.tradingDays.filter((day) => isDay(day) && day <= today))].sort().at(-2);
    const byAccount = Map.groupBy(holdings, (one) => one.account);
    const accounts = new Set([...Object.keys(history.accounts), ...byAccount.keys()]);
    return [...accounts].map((account) => {
      const held = byAccount.get(account) ?? [];
      const rows = securityRows(held);
      const evenings = Object.hasOwn(history.accounts, account) ? history.accounts[account] : undefined;
      rows.push({ name: 'Cash', value: figure(evenings?.at(-1)?.cash, 'Cash unavailable for the last evening.') });
      const sharesDay = freshness?.sharesAsOf[account];
      const stale =
        isDay(sharesDay) && staleThrough && sharesDay < staleThrough ? `Stale shares as of ${sharesDay}` : undefined;
      return { account, rows, stale };
    });
  }
  return { today, securityRows, benchmark, byAccountRows };
}

export function weight(row: Row, total: Row) {
  return figure(ratio(row.value, total.value), 'Value or total unavailable, or total is zero.');
}
