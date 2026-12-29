import type { PriceNow, PricesNowResult } from '../../core/prices-now.ts';
import { gainShare, type Holding, type PriceFrom, roundDollars, type ValuesInput, values } from '../../core/values.ts';
import type { Figure } from '../../parts/table.tsx';

type Input = {
  holdings: readonly (Holding & { account: string })[];
  market: Pick<ValuesInput, 'rates'>;
  pricing: PricesNowResult;
  history: { accounts: Record<string, readonly { day: string; cash: number | null; holdings: number | null }[]> };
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

type Detail = Row & { priceNote?: string | undefined };

const zeroCost = 'Cost is zero.';

function figure(value: number | null | undefined, unavailable: string, note?: string): Figure {
  if (value == null || !Number.isFinite(value)) {
    return { value: null, reason: note ? `${unavailable} ${note}` : unavailable };
  }
  return note ? { value, reason: note } : value;
}

function numberOf(value: Figure | undefined) {
  return typeof value === 'number' ? value : value?.value;
}

function sum(rows: readonly Detail[], metric: 'value' | 'gain' | 'cost' | 'dayChange') {
  let amount: number | null = null;
  let displayed: number | null = null;
  const missing: string[] = [];
  for (const row of rows) {
    const cell = row[metric];
    const value = numberOf(cell);
    if (value != null) {
      amount = (amount ?? 0) + value;
      displayed = (displayed ?? 0) + roundDollars(value);
    } else if (cell !== undefined) missing.push(row.name);
  }
  return {
    amount,
    displayed: displayed === null ? null : roundDollars(displayed),
    partial: missing.length ? `Omitted: ${missing.join(', ')}.` : undefined,
  };
}

function heading(name: string, rows: readonly Detail[], previous: number | null): Row {
  const value = sum(rows, 'value');
  const gain = sum(rows, 'gain');
  const cost = sum(rows, 'cost');
  const day = sum(rows, 'dayChange');
  const marked = rows.filter((row) => row.priceNote).map((row) => row.name);
  const priceNote = marked.length ? `See price notes: ${marked.join(', ')}.` : undefined;
  const note = (...reasons: (string | undefined)[]) => reasons.filter(Boolean).join(' ') || undefined;
  // The gain denominator excludes holdings whose gains could not be measured.
  const gainCost = rows.reduce((total, row) => total + (numberOf(row.gain) != null ? (numberOf(row.cost) ?? 0) : 0), 0);
  const shareReason = gain.amount !== null && gainCost === 0 ? zeroCost : 'Gain or its cost basis unavailable.';
  const dayShare = day.displayed !== null && previous !== null && previous !== 0 ? day.displayed / previous : null;
  const dayReason =
    previous === null
      ? 'Previous evening value unavailable.'
      : previous === 0
        ? 'Previous evening value is zero.'
        : 'No usable day change.';
  return {
    name,
    value: figure(value.displayed, 'No usable value sum.', note(value.partial, priceNote)),
    dayChange: figure(day.displayed, 'No usable day change.', note(day.partial, priceNote)),
    dayShare: figure(dayShare, dayReason, note(day.partial, priceNote)),
    gain: figure(gain.displayed, 'No usable gain sum.', note(gain.partial, priceNote)),
    share: figure(gainShare(gain.amount, gainCost), shareReason, note(gain.partial, priceNote)),
    cost: figure(cost.displayed, 'No usable cost sum.', cost.partial),
  };
}

function priceNote(day: string | null, from: PriceFrom, reportDay: string | null, quote?: PriceNow) {
  if (from === null) return undefined;
  return (
    [
      day === null ? 'Price date unavailable.' : reportDay !== null && day !== reportDay ? `Price is from ${day}.` : '',
      from === 'broker' ? 'Price is from the broker.' : '',
      from === 'quote' && quote?.suspect ? 'Quote is marked suspect.' : '',
    ]
      .filter(Boolean)
      .join(' ') || undefined
  );
}

export function calculate({ holdings, market: { rates }, pricing, history }: Input) {
  if (holdings.length === 0) return { sections: [], total: null };

  const groups = Map.groupBy(holdings, (one) => one.account);
  const accounts = new Set([...Object.keys(history.accounts), ...groups.keys()]);
  let previousTotal: number | null = 0;
  const sections = [...accounts].map((account) => {
    const held = groups.get(account) ?? [];
    const rows: Detail[] = values({ holdings: held, closes: {}, quotes: pricing.prices, rates }).holdings.map((one) => {
      const quote = Object.hasOwn(pricing.prices, one.symbol) ? pricing.prices[one.symbol] : undefined;
      const note = priceNote(one.priceDay, one.priceFrom, pricing.day, quote);
      const priceReason = Number.isFinite(one.price) ? 'Exchange rate unavailable.' : 'Price unavailable.';
      const gainReason = Number.isFinite(one.value) ? 'Cost unavailable.' : priceReason;
      const matchingPrice = one.priceFrom !== 'broker' && pricing.day !== null && one.priceDay === pricing.day;
      const changeReason = matchingPrice ? 'Day change unavailable.' : 'No price for the reported day.';
      return {
        name: one.symbol,
        priceNote: note,
        value: figure(one.value, priceReason, note),
        dayChange: figure(matchingPrice ? one.dayChange : null, changeReason, note),
        dayShare: figure(matchingPrice ? one.dayShare : null, changeReason, note),
        overnight: figure(matchingPrice ? quote?.overnight : null, 'Change before the open unavailable.', note),
        sinceOpen: figure(matchingPrice ? quote?.sinceOpen : null, 'Change since the open unavailable.', note),
        gain: figure(one.gain, gainReason, note),
        share: figure(one.gainShare, one.cost === 0 ? zeroCost : gainReason, note),
        shares: figure(one.quantity, 'Shares unavailable.'),
        cost: figure(one.cost, 'Cost unavailable in dollars.'),
      };
    });
    const evenings = Object.hasOwn(history.accounts, account) ? history.accounts[account] : undefined;
    const evening = evenings?.findLast((one) => one.day === pricing.previousDay);
    const cash = evening?.cash;
    const heldValue = evening?.holdings;
    const balance = cash != null && heldValue != null ? cash + heldValue : null;
    const previous = Number.isFinite(balance) ? balance : null;
    previousTotal = previousTotal === null || previous === null ? null : previousTotal + previous;
    rows.push({ name: 'Cash', value: figure(evenings?.at(-1)?.cash, 'Cash unavailable for the last evening.') });
    return { heading: heading(account, rows, previous), rows };
  });
  const total = heading(
    'Total',
    sections.flatMap(({ heading, rows }) => rows.map((row) => ({ ...row, name: `${heading.name}: ${row.name}` }))),
    Number.isFinite(previousTotal) ? previousTotal : null,
  );
  return { sections, total };
}
