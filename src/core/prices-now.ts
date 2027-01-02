/** Which prices a page shows, and what it says about them. */

import { own } from './values.ts';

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
};

export type PricesNowResult = {
  state: 'open' | 'late' | 'closed';
  at: string | null;
  day: string | null;
  prices: Record<string, PriceNow>;
};

const MINUTE_MS = 60_000;
const FRESH_MS = 20 * MINUTE_MS;
const FUTURE_MS = 2 * MINUTE_MS;
const OPEN_SECONDS = 9 * 3600 + 30 * 60;
const CLOSE_SECONDS = 16 * 3600;

const newYorkFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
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

/** The day in New York at a time. Null without a time. */
export function newYorkDay(at: string): string | null {
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? newYorkTime(ms).day : null;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A file may hold a close of zero or below. That is no price, so its day is a gap. */
export function isPrice(value: number | null | undefined): value is number {
  return Number.isFinite(value) && Number(value) > 0;
}

/**
 * The newest row with a price and the one before it, whatever the order. None before it if that day is a gap. If the
 * shares were split since, on the day `split`, there is none, because any price from before is that of another share.
 */
export function newestRows(rows: readonly PriceRow[] | undefined) {
  let newest: PriceRow | undefined;
  for (const row of rows ?? []) {
    if (isPrice(row.close) && (!newest || row.day > newest.day)) newest = row;
  }
  let before: PriceRow | undefined;
  let split = '';
  for (const row of rows ?? []) {
    if (newest && row.day < newest.day && (!before || row.day > before.day)) before = row;
    const isSplit = (row.split ?? 1) !== 1 || (row.spin_off ?? 1) !== 1;
    if (isSplit && row.day > (newest?.day ?? '') && row.day > split) split = row.day;
  }
  if (split) return { split };
  return { newest, before: isPrice(before?.close) ? before : undefined };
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
  let day: string | null = typeof indexQuote?.day === 'string' ? indexQuote.day : null;
  // A day on which the index has no price was a trading day all the same.
  for (const row of input.indexHistory ?? []) if (day === null || row.day > day) day = row.day;

  const symbols = new Set<string>();
  for (const symbol of Object.keys(input.quotes ?? {})) symbols.add(symbol);
  for (const symbol of Object.keys(input.histories ?? {})) symbols.add(symbol);

  const prices = new Map<string, PriceNow>();
  for (const symbol of symbols) {
    const { newest, before, split = '' } = newestRows(own(input.histories, symbol));
    const given = own(input.quotes, symbol);
    const quote = given && given.day >= split ? given : undefined;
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

    prices.set(symbol, { last, previous, day: priceDay, from, overnight, sinceOpen });
  }

  return { state, at, day, prices: Object.fromEntries(prices) };
}
