/** Which prices a page shows, and what it says about them. */

export type QuoteNow = {
  last: number;
  at?: string | null;
  day: string;
  previous?: number | null;
  previous_day?: string;
  open?: number | null;
  currency?: string;
  suspect?: boolean;
};

export type PriceRow = {
  day: string;
  close: number;
  dividend?: number | null;
  split?: number | null;
  spin_off?: number | null;
  source?: string;
};

export type PricesNowInput = {
  now: string;
  indexQuote?: QuoteNow | null;
  quotes?: Readonly<Record<string, QuoteNow | undefined>> | null;
  histories?: Readonly<Record<string, readonly PriceRow[] | undefined>> | null;
  indexHistory?: readonly PriceRow[] | null;
};

export type PriceNow = {
  last: number;
  previous: number | null;
  day: string;
  from: 'quote' | 'close';
  overnight: number | null;
  sinceOpen: number | null;
  suspect?: boolean;
};

export type PricesNowResult = {
  state: 'open' | 'late' | 'closed';
  at: string | null;
  day: string | null;
  previousDay: string | null;
  prices: Record<string, PriceNow>;
};

const MINUTE_MS = 60_000;
const FRESH_MS = 20 * MINUTE_MS;
const FUTURE_MS = 2 * MINUTE_MS;
const OPEN_SECONDS = 9 * 3600 + 30 * 60;
const CLOSE_SECONDS = 16 * 3600;

export const newYorkZone = 'America/New_York';

const newYorkFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: newYorkZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function newYorkTime(ms: number): { day: string; weekday: number; seconds: number } {
  const parts = newYorkFormat.formatToParts(new Date(ms));
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? '0';
  const year = Number(value('year'));
  const month = Number(value('month'));
  const date = Number(value('day'));
  const seconds =
    Number(value('hour')) * 3600 + Number(value('minute')) * 60 + Number(value('second')) + (ms % 1000) / 1000;
  return {
    day: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(date).padStart(2, '0')}`,
    weekday: new Date(Date.UTC(year, month - 1, date)).getUTCDay(),
    seconds,
  };
}

function own<T>(map: Readonly<Record<string, T | undefined>> | null | undefined, key: string): T | undefined {
  if (map == null || !Object.hasOwn(map, key)) return undefined;
  return map[key];
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function newestRows(rows: readonly PriceRow[] | undefined) {
  let newest: PriceRow | undefined;
  for (const row of rows ?? []) {
    if (!newest || row.day > newest.day) newest = row;
  }
  let before: PriceRow | undefined;
  if (newest) {
    for (const row of rows ?? []) {
      if (row.day < newest.day && (!before || row.day > before.day)) before = row;
    }
  }
  return { newest, before };
}

function stateOf(
  input: PricesNowInput,
  nowMs: number,
): { state: PricesNowResult['state']; at: string | null; quote: QuoteNow | undefined } {
  const quote = input.indexQuote ?? undefined;
  const local = newYorkTime(nowMs);
  const inSession =
    local.weekday >= 1 && local.weekday <= 5 && local.seconds >= OPEN_SECONDS && local.seconds < CLOSE_SECONDS;
  const atMs = typeof quote?.at === 'string' ? Date.parse(quote.at) : Number.NaN;
  const age = nowMs - atMs;
  if (inSession && quote && quote.day === local.day && Number.isFinite(age)) {
    if (age >= -FUTURE_MS && age <= FRESH_MS) return { state: 'open', at: quote.at ?? null, quote };
    if (age > FRESH_MS) return { state: 'late', at: quote.at ?? null, quote };
  }
  return { state: 'closed', at: null, quote };
}

/** Which prices to show: live, late or closing, and the price of each symbol. */
export function pricesNow(input: PricesNowInput): PricesNowResult {
  const nowMs = Date.parse(input.now);
  const { state, at, quote: indexQuote } = stateOf(input, nowMs);
  const { newest: indexNewest, before: indexBefore } = newestRows(input.indexHistory ?? undefined);
  const quoteDay = typeof indexQuote?.day === 'string' ? indexQuote.day : null;
  const useIndexClose = indexNewest && (quoteDay === null || indexNewest.day >= quoteDay);
  const day = useIndexClose ? indexNewest.day : quoteDay;
  const quotedPrevious = indexQuote?.previous_day;
  const previousClose = useIndexClose ? indexBefore : indexNewest;
  const previousDay =
    !useIndexClose && day !== null && typeof quotedPrevious === 'string' && quotedPrevious < day
      ? quotedPrevious
      : (previousClose?.day ?? null);

  const symbols = new Set<string>();
  for (const symbol of Object.keys(input.quotes ?? {})) symbols.add(symbol);
  for (const symbol of Object.keys(input.histories ?? {})) symbols.add(symbol);

  const prices = new Map<string, PriceNow>();
  for (const symbol of symbols) {
    const quote = own(input.quotes, symbol);
    const { newest, before } = newestRows(own(input.histories, symbol));
    let last: number;
    let previous: number | null;
    let priceDay: string;
    let from: PriceNow['from'];

    if (quote && (!newest || quote.day > newest.day)) {
      last = quote.last;
      previous = finiteOrNull(quote.previous);
      priceDay = quote.day;
      from = 'quote';
    } else if (newest) {
      last = newest.close;
      priceDay = newest.day;
      from = 'close';
      const split = newest.split ?? 1;
      const spin = newest.spin_off ?? 1;
      previous =
        before &&
        Number.isFinite(before.close) &&
        split > 0 &&
        spin > 0 &&
        Number.isFinite(split) &&
        Number.isFinite(spin)
          ? before.close / split / spin
          : null;
    } else {
      continue;
    }

    let overnight: number | null = null;
    let sinceOpen: number | null = null;
    const open = finiteOrNull(quote?.open);
    if (quote && quote.day === priceDay && open !== null && open !== 0) {
      if (previous !== null && previous !== 0) {
        const value = open / previous - 1;
        if (Number.isFinite(value)) overnight = value;
      }
      const value = last / open - 1;
      if (Number.isFinite(value)) sinceOpen = value;
    }

    prices.set(symbol, {
      last,
      previous,
      day: priceDay,
      from,
      overnight,
      sinceOpen,
      ...(from === 'quote' && quote?.suspect === true ? { suspect: true } : {}),
    });
  }

  return { state, at, day, previousDay, prices: Object.fromEntries(prices) };
}
