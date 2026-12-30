import { type Observation, together } from '../../core/account-return.ts';
import { dayReturns } from '../../core/growth.ts';
import { type Period, periods } from '../../core/periods.ts';
import { type PricesNowInput, type PricesNowResult, pricesNow } from '../../core/prices-now.ts';
import { overPeriod, type ResultsInput } from '../../core/results.ts';
import { trading } from '../../core/trading.ts';
import { type Holding, rateOf, type ValuesInput, values } from '../../core/values.ts';
import type { Figure } from '../../parts/table.tsx';
import { figure, ratio, sumFigure, zeroCost } from './figures.ts';
import { groups } from './groups/list.ts';

type Input = {
  holdings: readonly (Holding & { account: string; kind?: string; name?: string | undefined })[];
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
  description?: string | undefined;
  kind?: string | undefined;
  trading?: ReturnType<typeof trading> | undefined;
  closeDay?: string | undefined;
  price?: Figure;
  weight?: Figure;
  dayChange?: Figure;
  dayShare?: Figure;
  overnight?: Figure;
  sinceOpen?: Figure;
  gain?: Figure;
  share?: Figure;
  shares?: Figure;
  cost?: Figure;
};

function heading(name: string, rows: readonly Row[], previous: number | null, sameSymbol = false): Row {
  const result = { name, value: sumFigure(rows) };
  for (const column of new Set(groups.flatMap((group) => group.columns))) {
    Object.assign(result, column.aggregate?.(rows, previous, sameSymbol));
  }
  return result;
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

const funds = {
  DIA: 'Dow',
  SPY: 'S&P 500',
  ONEQ: 'Nasdaq Composite',
  QQQ: 'Nasdaq 100',
  IWM: 'Russell 2000',
};

function marketReturns(market: Input['market'], { prices, day }: PricesNowResult, today: string) {
  return Object.entries(funds).map(([symbol, index]) => {
    const history = market.histories?.[symbol] ?? [];
    const quote = prices[symbol];
    const price =
      quote &&
      quote.day === day &&
      isDay(quote.day) &&
      quote.last > 0 &&
      Number.isFinite(quote.last) &&
      history.at(-2)?.day !== day
        ? quote.last
        : null;
    const previous = quote?.previous;
    const change = price !== null && previous != null && previous > 0 ? price / previous - 1 : null;
    const fund = { symbol, index, price, today: change };
    const unavailable = { ...fund, month: null, year: null, twelveMonths: null };
    if (!day || change === null) return unavailable;

    if (history.some((row, i) => !isDay(row.day) || row.day <= (history[i - 1]?.day ?? ''))) return unavailable;
    // Today's return replaces the last step even when the close is already stored.
    const rows = history.filter((row) => row.day < day);
    const previousDay = quote?.from === 'quote' ? market.quotes?.[symbol]?.previous_day : undefined;
    if (previousDay && previousDay !== rows.at(-1)?.day) return unavailable;
    const days = rows.map((row) => row.day);
    // Give periods an unavailable fallback instead of a partial period starting at the first close.
    const { month, year, twelveMonths } = periods({ days: ['', ...days, day], today });
    const changes = dayReturns({ rows }, { dividends: true });

    function compound(period: Period | null) {
      if (!period?.from || change === null) return null;
      let growth = 1;
      for (const step of changes.slice(days.indexOf(period.from))) {
        if (step === null) return null;
        growth *= 1 + step;
      }
      return growth * (1 + change) - 1;
    }
    return {
      ...fund,
      month: compound(month),
      year: compound(year),
      twelveMonths: compound(twelveMonths),
    };
  });
}

function movers(rows: readonly Row[]) {
  const known = rows.flatMap(({ name, dayChange, dayShare }, holdingIndex) =>
    typeof dayChange === 'number' && typeof dayShare === 'number' ? [{ holdingIndex, name, dayChange, dayShare }] : [],
  );
  known.sort((a, b) => b.dayChange - a.dayChange);
  return {
    gains: known.filter((row) => row.dayChange > 0).slice(0, 3),
    losses: known
      .filter((row) => row.dayChange < 0)
      .slice(-3)
      .reverse(),
    missing: rows.length - known.length,
  };
}

const marketDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', dateStyle: 'short' });

export const modes = { account: 'By account', symbol: 'All accounts', kind: 'By kind' };

export function calculate({ holdings, market, history, freshness }: Input, mode: keyof typeof modes = 'account') {
  const now = pricesNow(market);
  const { prices, ...status } = now;
  const { closes, rates } = market;

  // The prices and the evenings can both lag the actual market date.
  const today = marketDate.format(new Date(market.now));
  const marketFunds = marketReturns(market, now, today);
  if (holdings.length === 0) return { status, marketFunds, moved: movers([]), sections: [], total: null, returns: [] };
  const bySecurity = new Map<string, ReturnType<typeof trading>>();
  const benchmark = market.indexHistory ?? market.histories?.SPY ?? [];
  const byAccount = Map.groupBy(holdings, (one) => one.account);
  const accounts = new Set([...Object.keys(history.accounts), ...byAccount.keys()]);
  let previousTotal: number | null = 0;
  const staleThrough = [...new Set(freshness?.tradingDays.filter((day) => isDay(day) && day <= today))].sort().at(-2);
  let sections = [...accounts].map((account) => {
    const held = byAccount.get(account) ?? [];
    const { holdings: valued } = values({ holdings: held, closes, rates, quotes: prices });
    const rows: Row[] = held.map((holding, index) => {
      const one = valued[index];
      if (!one) throw new Error('Missing valuation');
      const rate = rateOf(holding.currency, rates);
      const broker = one.priceFrom === 'broker';
      const price = !broker && status.day && one.priceDay === status.day ? prices[one.symbol] : undefined;
      const rows = market.histories?.[one.symbol] ?? [];
      if (!bySecurity.has(one.symbol)) bySecurity.set(one.symbol, trading({ history: rows, index: benchmark }));
      const notes = [];
      if (broker) notes.push('Broker price');
      if (status.day && one.priceFrom && one.priceDay !== status.day) notes.push(one.priceDay ?? 'Unknown price date');
      if (one.priceFrom === 'quote' && market.quotes?.[one.symbol]?.suspect) notes.push('Suspect quote');
      const priceReason = Number.isFinite(one.price) ? 'Exchange rate unavailable.' : 'Price unavailable.';
      const gainReason = Number.isFinite(one.value) ? 'Cost unavailable.' : priceReason;
      return {
        name: one.symbol,
        trading: bySecurity.get(one.symbol),
        closeDay: rows.at(-1)?.day,
        description: holding.name,
        kind: holding.kind,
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
  const subtotal = (cash: boolean) => sumFigure(all.filter((row) => row.cash === cash));
  const total = { ...heading('Total', all, previousTotal), holdings: subtotal(false), cash: subtotal(true) };
  const held = sections.flatMap(({ rows }) => rows.slice(0, -1));
  const bySymbol = Map.groupBy(held, (row) => row.name);
  const symbols = Array.from(bySymbol, ([name, rows]) => {
    const [first] = rows;
    if (!first) throw new Error('Empty symbol group');
    if (rows.length === 1) return first;
    return {
      ...heading(name, rows, null, true),
      trading: first.trading,
      closeDay: first.closeDay,
      kind: rows.every((row) => row.kind === first.kind) ? first.kind : undefined,
      description: rows.find((row) => row.description)?.description,
      note: [...new Set(rows.map((row) => row.note).filter(Boolean))].join(', '),
    };
  });
  if (mode !== 'account') {
    const cash = { name: 'Cash', value: total.cash };
    total.note = sections.flatMap(({ heading: { name, note } }) => (note ? [`${name}: ${note}`] : [])).join(', ');
    if (mode === 'symbol') sections = [{ heading: { ...total, name: modes.symbol }, rows: [...symbols, cash] }];
    else {
      const kinds = Map.groupBy(symbols, (row) => row.kind || 'Unknown');
      sections = Array.from(kinds, ([kind, rows]) => {
        const positions = rows.flatMap((row) => bySymbol.get(row.name) ?? [row]);
        return { heading: heading(kind, positions, null), rows };
      });
      sections.push({ heading: { ...cash, name: 'Cash balances' }, rows: [cash] });
    }
  }
  for (const row of [total, ...sections.flatMap(({ heading, rows }) => [heading, ...rows])]) {
    row.weight = figure(ratio(row.value, total.value), 'Value or total unavailable, or total is zero.');
  }
  return {
    status,
    marketFunds,
    moved: movers(held),
    sections,
    total,
    returns: accountReturns(history, accounts, today),
  };
}
