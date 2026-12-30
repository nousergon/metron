import { type Observation, together } from '../../core/account-return.ts';
import { type Period, periods } from '../../core/periods.ts';
import { type PricesNowInput, pricesNow } from '../../core/prices-now.ts';
import { overPeriod, type ResultsInput } from '../../core/results.ts';
import { type Holding, type ValuesInput, values } from '../../core/values.ts';
import type { Figure } from '../../parts/table.tsx';

type Input = {
  holdings: readonly (Holding & { account: string })[];
  market: PricesNowInput & Pick<ValuesInput, 'closes' | 'rates'>;
  history: Partial<Omit<ResultsInput, 'observations'>> & {
    accounts: Record<string, readonly (Partial<Observation> & Pick<Observation, 'cash'>)[]>;
  };
  freshness?: { tradingDays: readonly string[]; sharesAsOf: Record<string, string> };
};

export type Row = {
  name: string;
  value: Figure;
  note?: string;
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

function sum(rows: readonly Row[], metric: 'value' | 'gain' | 'cost' | 'dayChange') {
  let amount: number | null = null;
  const missing: string[] = [];
  for (const row of rows) {
    const value = row[metric];
    if (typeof value === 'number') amount = (amount ?? 0) + value;
    else if (value !== undefined) missing.push(row.name);
  }
  return { amount, partial: missing.length ? `Omitted: ${missing.join(', ')}.` : undefined };
}

function ratio(amount: number | null, basis: number | null) {
  return amount !== null && basis !== null && Number.isFinite(basis) && basis !== 0 ? amount / basis : null;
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

function isDay(day: string | undefined): day is string {
  if (!day) return false;
  const time = Date.parse(day);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}

function combined(history: Input['history'], accounts: ReadonlySet<string>, today: string) {
  const grouped = new Map<string, Observation[]>();
  for (const account of accounts) {
    const seen = new Set<string>();
    const evenings = Object.hasOwn(history.accounts, account) ? history.accounts[account] : undefined;
    if (!evenings?.length) return [];
    for (const one of evenings) {
      const { day, holdings, shares, cash } = one;
      if (
        !isDay(day) ||
        day > today ||
        seen.has(day) ||
        holdings === undefined ||
        !Number.isFinite(holdings) ||
        !shares ||
        !Object.values(shares).every(Number.isFinite) ||
        (cash !== null && !Number.isFinite(cash))
      ) {
        return [];
      }
      seen.add(day);
      const group = grouped.get(day) ?? [];
      group.push({ ...one, day, holdings, shares });
      grouped.set(day, group);
    }
  }
  const groups = [...grouped.values()];
  return groups.every((group) => group.length === accounts.size) ? groups.map((group) => together(group)) : [];
}

function accountReturns(history: Input['history'], accounts: ReadonlySet<string>, today: string) {
  const { transactions, ratesByDay } = history;
  const observations = combined(history, accounts, today);
  const days = observations.map(({ day }) => day);
  const { month, year, twelveMonths } = periods({ days, today });

  function result(label: string, period: Period | null) {
    const span =
      period && transactions
        ? overPeriod({ ...period, observations, transactions, ...(ratesByDay && { ratesByDay }) })
        : null;
    const account = span?.afterCosts;
    const holdings = span?.holdingsAlone;
    const alone = !Number.isFinite(account) && Number.isFinite(holdings);
    return {
      label: alone ? `${label} (holdings alone)` : `${label} (account return)`,
      value: figure(alone ? holdings : account, span?.reason ?? 'Incomplete account history.'),
    };
  }
  return [result('This month', month), result('This year', year), result('Twelve months', twelveMonths)];
}

const marketDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', dateStyle: 'short' });

export function calculate({ holdings, market, history, freshness }: Input) {
  const { prices, ...status } = pricesNow(market);
  const { closes, rates } = market;
  if (holdings.length === 0) return { status, sections: [], total: null, returns: [] };

  // The prices and the evenings can both lag the actual market date.
  const today = marketDate.format(new Date(market.now));
  const groups = Map.groupBy(holdings, (one) => one.account);
  const accounts = new Set([...Object.keys(history.accounts), ...groups.keys()]);
  let previousTotal: number | null = 0;
  const staleThrough = [...new Set(freshness?.tradingDays.filter((day) => isDay(day) && day <= today))].sort().at(-2);
  const sections = [...accounts].map((account) => {
    const held = groups.get(account) ?? [];
    const rows: Row[] = values({ holdings: held, closes, rates, quotes: prices }).holdings.map((one) => {
      const broker = one.priceFrom === 'broker';
      const price = !broker && status.day && one.priceDay === status.day ? prices[one.symbol] : undefined;
      const notes = [];
      if (broker) notes.push('Broker price');
      if (status.day && one.priceFrom && one.priceDay !== status.day) notes.push(one.priceDay ?? 'Unknown price date');
      if (one.priceFrom === 'quote' && market.quotes?.[one.symbol]?.suspect) notes.push('Suspect quote');
      const priceReason = Number.isFinite(one.price) ? 'Exchange rate unavailable.' : 'Price unavailable.';
      const gainReason = Number.isFinite(one.value) ? 'Cost unavailable.' : priceReason;
      return {
        name: one.symbol,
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
    const evenings = Object.hasOwn(history.accounts, account) ? history.accounts[account] : undefined;
    rows.push({ name: 'Cash', value: figure(evenings?.at(-1)?.cash, 'Cash unavailable for the last evening.') });
    const evening = evenings?.findLast(({ day }) => !!day && !!status.day && day < status.day);
    const previous = evening?.cash != null && evening.holdings != null ? evening.cash + evening.holdings : null;
    previousTotal = previousTotal !== null && previous !== null ? previousTotal + previous : null;
    const title = heading(account, rows, previous);
    const sharesDay = freshness?.sharesAsOf[account];
    if (isDay(sharesDay) && staleThrough && sharesDay < staleThrough) title.note = `Stale shares as of ${sharesDay}`;
    return { heading: title, rows };
  });
  const all = sections.flatMap(({ heading, rows }) =>
    rows.map((row, index) => ({ ...row, name: `${heading.name}: ${row.name}`, cash: index === rows.length - 1 })),
  );
  function subtotal(cash: boolean) {
    const { amount, partial } = sum(
      all.filter((row) => row.cash === cash),
      'value',
    );
    return figure(amount, 'No usable value sum.', partial);
  }
  const total = { ...heading('Total', all, previousTotal), holdings: subtotal(false), cash: subtotal(true) };
  return { status, sections, total, returns: accountReturns(history, accounts, today) };
}
