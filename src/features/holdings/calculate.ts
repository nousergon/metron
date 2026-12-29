import { type PricesNowInput, pricesNow } from '../../core/prices-now.ts';
import { type Holding, type ValuesInput, values } from '../../core/values.ts';
import type { Figure } from '../../parts/table.tsx';

type Input = {
  holdings: readonly (Holding & { account: string })[];
  market: PricesNowInput & Pick<ValuesInput, 'closes' | 'rates'>;
  history: { accounts: Record<string, readonly { day?: string; holdings?: number; cash: number | null }[]> };
};

export type Row = {
  name: string;
  value: Figure;
  dayChange?: Figure;
  dayShare?: Figure;
  overnight?: Figure;
  sinceOpen?: Figure;
  gain?: Figure;
  share?: Figure;
  shares?: Figure;
  cost?: Figure;
};

const zeroCost = 'Cost is zero.';

function figure(value: number | null | undefined, unavailable: string, partial?: string): Figure {
  if (value == null || !Number.isFinite(value)) {
    return { value: null, reason: partial ? `${unavailable} ${partial}` : unavailable };
  }
  return partial ? { value, reason: partial } : value;
}

function sum(rows: readonly Row[], metric: 'value' | 'dayChange' | 'gain' | 'cost') {
  let amount: number | null = null;
  const missing: string[] = [];
  for (const row of rows) {
    const value = row[metric];
    if (typeof value === 'number') amount = (amount ?? 0) + value;
    else if (value?.value != null) amount = (amount ?? 0) + value.value;
    else if (value !== undefined) missing.push(row.name);
  }
  return { amount, partial: missing.length ? `Omitted: ${missing.join(', ')}.` : undefined };
}

function ratio(amount: number | null, basis: number | null) {
  return amount !== null && basis && Number.isFinite(basis) ? amount / basis : null;
}

function heading(name: string, rows: readonly Row[], previous: number | null): Row {
  const change = sum(rows, 'dayChange');
  const value = sum(rows, 'value');
  const gain = sum(rows, 'gain');
  const cost = sum(rows, 'cost');
  // The gain denominator excludes holdings whose gains could not be measured.
  const gainCost = rows.reduce(
    (total, row) => total + (typeof row.gain === 'number' && typeof row.cost === 'number' ? row.cost : 0),
    0,
  );
  const share = ratio(gain.amount, gainCost);
  const shareReason = Number.isFinite(gain.amount) && gainCost === 0 ? zeroCost : 'Gain or its cost basis unavailable.';
  return {
    name,
    value: figure(value.amount, 'No usable value sum.', value.partial),
    dayChange: figure(change.amount, 'Day change unavailable.', change.partial),
    dayShare: figure(ratio(change.amount, previous), 'Day change or previous value unavailable.', change.partial),
    gain: figure(gain.amount, 'No usable gain sum.', gain.partial),
    share: figure(share, shareReason, gain.partial),
    cost: figure(cost.amount, 'No usable cost sum.', cost.partial),
  };
}

export function calculate({ holdings, market, history }: Input) {
  const { prices, day, previousDay, state, at } = pricesNow(market);
  const report = { day, state, at };
  if (holdings.length === 0) return { report, sections: [], total: null };

  const groups = Map.groupBy(holdings, (one) => one.account);
  const accounts = new Set([...Object.keys(history.accounts), ...groups.keys()]);
  let previousTotal: number | null = 0;
  const sections = [...accounts].map((account) => {
    const held = groups.get(account) ?? [];
    const rows: Row[] = values({
      holdings: held,
      closes: market.closes,
      rates: market.rates,
      quotes: prices,
    }).holdings.map((one) => {
      const priceReason = Number.isFinite(one.price) ? 'Exchange rate unavailable.' : 'Price unavailable.';
      const gainReason = Number.isFinite(one.value) ? 'Cost unavailable.' : priceReason;
      const broker = one.priceFrom === 'broker';
      const quote = market.quotes?.[one.symbol];
      const reasons = [];
      if (broker) reasons.push('Broker price.');
      if (one.priceFrom && one.priceDay !== day)
        reasons.push(one.priceDay ? `Price of ${one.priceDay}.` : 'Price date unknown.');
      if (!broker && quote?.suspect && quote.day === one.priceDay) reasons.push('Suspect quote.');
      const current = !broker && day !== null && one.priceDay === day;
      const price = current ? prices[one.symbol] : undefined;
      return {
        name: one.symbol,
        value: figure(one.value, priceReason, reasons.join(' ')),
        dayChange: figure(current ? one.dayChange : null, 'Day change unavailable.'),
        dayShare: figure(current ? one.dayShare : null, 'Day change unavailable.'),
        overnight: figure(price?.overnight, 'Previous close or opening price unavailable.'),
        sinceOpen: figure(price?.sinceOpen, 'Opening price unavailable.'),
        gain: figure(one.gain, gainReason),
        share: figure(one.gainShare, one.cost === 0 ? zeroCost : gainReason),
        shares: figure(one.quantity, 'Shares unavailable.'),
        cost: figure(one.cost, 'Cost unavailable in dollars.'),
      };
    });
    const evenings = Object.hasOwn(history.accounts, account) ? history.accounts[account] : undefined;
    rows.push({ name: 'Cash', value: figure(evenings?.at(-1)?.cash, 'Cash unavailable for the last evening.') });
    const evening = evenings?.findLast(({ day }) => day === previousDay);
    const previous = evening?.cash != null && evening.holdings != null ? evening.cash + evening.holdings : null;
    previousTotal = previousTotal !== null && previous !== null ? previousTotal + previous : null;
    return { heading: heading(account, rows, previous), rows };
  });
  const total = heading(
    'Total',
    sections.flatMap(({ heading, rows }) => rows.map((row) => ({ ...row, name: `${heading.name}: ${row.name}` }))),
    previousTotal,
  );
  return { report, sections, total };
}
