import { type DayResult, streak } from '../core/streak.ts';
import { history } from '../data/market.ts';
import type { Db } from '../store/db.ts';
import { explanations, isExplained } from './compare.ts';
import { LIVE } from './figures.ts';

type Compared = { day: string; account: string; name: string; same: boolean; compared: boolean };

const number = (day: string | null) => day && Number(day.replaceAll('-', ''));

/** Counts the evenings that `compare` stored, with the explanations of now. Live figures are of no evening. */
export async function countStreak(db: Db, { market, portfolio }: { market: string; portfolio: string }) {
  const days = (await history(market, 'SPY'))?.rows.map(({ day }) => day);
  if (!days?.length) throw new Error('No day of trading');
  if (!(await db.query('select 1 from account where portfolio = $1 limit 1', [portfolio])).rows.length) {
    throw new Error('Unknown portfolio');
  }
  // A figure that only one side has is a difference.
  const { rows } = await db.query<Compared>(
    `select day, account, name, bool_and(same is true) as same, bool_or(side = 'both') as compared
     from figure where portfolio = $1 and not starts_with(name, $2) group by day, account, name`,
    [portfolio, LIVE],
  );
  const known = await explanations(db);
  const byDay = Map.groupBy(rows, ({ day }) => day);
  function resultOf(day: string): DayResult {
    const figures = byDay.get(day) ?? [];
    if (!figures.some(({ compared }) => compared)) return 'not compared';
    return figures.every((one) => one.same || isExplained(known, day, one)) ? 'clean' : 'different';
  }
  const { from, to, ...rest } = streak(days, resultOf);
  return { ...rest, from: number(from), to: number(to) };
}
