import { rateOn } from '../../core/account-return.ts';
import { own } from '../../core/values.ts';
import { dailyReturns } from '../../parts/daily-returns.ts';
import { amount, type Row } from '../../parts/figures.ts';
import type { Input } from './calculate.ts';

const tradingDays = 60;
const minutesOfTrading = 390;

/** The standard deviation of a sample. */
function deviation(values: readonly number[]) {
  const mean = values.reduce((sum, one) => sum + one, 0) / values.length;
  return Math.sqrt(values.reduce((sum, one) => sum + (one - mean) ** 2, 0) / (values.length - 1));
}

/** The minutes since a quote, or null if its time is missing or can't be read. */
function ageOf(now: string, at: string | null | undefined) {
  const minutes = (Date.parse(now) - Date.parse(at ?? '')) / 60_000;
  return Number.isFinite(minutes) ? Math.max(0, minutes) : null;
}

/**
 * How many dollars the value of the holdings can have moved since their quotes, 19 times in 20: what these shares would
 * have gained on each of the last days, each as far as the age of its quote goes. Null while nothing is live.
 */
export function movedSince(
  held: readonly Row[],
  { market, history }: Pick<Input, 'market' | 'history'>,
  at: string | null,
) {
  if (at === null) return null;
  const days = (market.indexHistory ?? []).slice(-tradingDays - 1).map(({ day }) => day);
  const gains = new Array<number>(tradingDays).fill(0);
  const withoutTime = new Set<string>();
  const withoutPrices = new Set<string>();
  const ages: number[] = [];
  let counted = 0;
  for (const { name, value, currency, notLive } of held) {
    const worth = amount(value);
    if (notLive || worth === null) continue;
    const age = ageOf(market.now, own(market.quotes, name)?.at);
    if (age === null) {
      withoutTime.add(name);
      continue;
    }
    ages.push(age);
    const returns =
      days.length > tradingDays &&
      dailyReturns(own(market.histories, name) ?? [], days, (day) =>
        rateOn(history.ratesByDay ?? {}, currency ?? '', day),
      );
    if (!returns) {
      withoutPrices.add(name);
      continue;
    }
    counted += 1;
    const since = worth * Math.sqrt(Math.min(1, age / minutesOfTrading));
    for (const [i, change] of returns.entries()) gains[i] = (gains[i] ?? 0) + since * change;
  }
  if (!ages.length && !withoutTime.size) return null;
  return {
    /** The age of the oldest quote, whether its holding is counted or not. */
    minutes: ages.length ? Math.round(Math.max(...ages)) : null,
    dollars: counted ? 1.96 * deviation(gains) : null,
    withoutTime: [...withoutTime],
    withoutPrices: [...withoutPrices],
  };
}
