import { rateOn } from '../../core/account-return.ts';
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
  const age = (time: string) => Math.max(0, (Date.parse(market.now) - Date.parse(time)) / 60_000);
  const days = (market.indexHistory ?? []).slice(-tradingDays - 1).map(({ day }) => day);
  const gains = new Array<number>(tradingDays).fill(0);
  const without = new Set<string>();
  let minutes = 0;
  for (const { name, value, currency, notLive } of held) {
    const worth = amount(value);
    if (notLive || worth === null) continue;
    const returns =
      days.length > tradingDays &&
      dailyReturns(market.histories?.[name] ?? [], days, (day) =>
        rateOn(history.ratesByDay ?? {}, currency ?? '', day),
      );
    if (!returns) {
      without.add(name);
      continue;
    }
    const own = age(market.quotes?.[name]?.at ?? at);
    minutes = Math.max(minutes, own);
    const since = worth * Math.sqrt(Math.min(1, own / minutesOfTrading));
    for (const [i, change] of returns.entries()) gains[i] = (gains[i] ?? 0) + since * change;
  }
  if (minutes === 0) return null;
  const dollars = 1.96 * deviation(gains);
  return { minutes: Math.round(minutes), dollars, without: [...without] };
}
