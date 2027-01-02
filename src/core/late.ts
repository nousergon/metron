import { addsUp } from './account-return.ts';
import type { Transaction } from './transactions.ts';

type Evening = { day: string; cash: number | null; shares: Record<string, number> | null };

/** So many evenings on, one that still doesn't add up is a real gap. */
const most = 10;

/**
 * The evenings of one account on which its broker was behind. Holdings or a transaction can come days late: then the
 * evening before and the transactions since don't give this one, but they give a later one. So it is with an evening of
 * unknown cash or shares.
 */
export function lateEvenings(
  evenings: readonly Evening[],
  transactions: readonly Transaction[],
  ratesByDay: Parameters<typeof addsUp>[3],
): Set<string> {
  const days = evenings.toSorted((a, b) => a.day.localeCompare(b.day));
  const rows = transactions.toSorted((a, b) => a.date.localeCompare(b.date));
  const late = new Set<string>();
  let start = 0;
  for (let at = 0; at < days.length - 1; ) {
    const from = days[at];
    if (!from) break;
    while ((rows[start]?.date ?? '~') <= from.day) start++;
    let end = start;
    const next = days.slice(at + 1, at + 1 + most).findIndex((to) => {
      while ((rows[end]?.date ?? '~') <= to.day) end++;
      return addsUp(from, to, rows.slice(start, end), ratesByDay);
    });
    const skipped = days.slice(at + 1, at + 1 + Math.max(next, 0));
    for (const { day } of skipped) late.add(day);
    at += 1 + skipped.length;
  }
  return late;
}
