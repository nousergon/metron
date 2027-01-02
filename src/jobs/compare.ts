import { type Comparison, compare, type NamedFigure } from '../core/compare.ts';
import type { Db } from '../store/db.ts';

type Count = Record<'compared' | 'same' | 'different' | 'onlyOther' | 'onlyOurs', number>;

function readFigure(line: string, portfolio: string): NamedFigure {
  const row = JSON.parse(line);
  const { account, name, subject, value, reason } = row;
  // An empty subject is how the table keeps a figure without one.
  const text = [row.portfolio, account, name, subject ?? 'none', reason ?? 'none'];
  if (!text.every((one) => typeof one === 'string' && one.trim()) || subject === undefined) throw new Error();
  if (row.portfolio !== portfolio || !(value === null || Number.isFinite(value))) throw new Error();
  return { portfolio, account, name, subject, value, ...(reason && { reason }) };
}

/** Another program's figures, one JSON line each. An error says nothing of the line, which is private. */
export function readFigures(input: string, portfolio: string): NamedFigure[] {
  try {
    return input.split('\n').flatMap((line) => (line.trim() ? [readFigure(line, portfolio)] : []));
  } catch {
    throw new Error('A line is no figure of this portfolio');
  }
}

const key = ({ account, name, subject }: Comparison['onlyOurs'][number]) => JSON.stringify([account, name, subject]);

/**
 * Compares the figures of one evening and keeps both sides, in place of an earlier comparison of that evening.
 * `same` is null for a figure that only one side has.
 */
export async function storeComparison(
  db: Db,
  { day, portfolio, other, ours }: { day: string; portfolio: string; other: NamedFigure[]; ours: NamedFigure[] },
): Promise<Count & { day: number; differ: Record<string, number> }> {
  const { compared, same, differences, onlyOther, onlyOurs } = compare(other, ours);
  const others = new Map(other.map((one) => [key(one), one]));
  const own = new Map(ours.map((one) => [key(one), one]));
  const different = new Set(differences.map(key));
  const rows = [...new Map([...others, ...own])].map(([id, { account, name, subject }]) => {
    const [theirs, mine] = [others.get(id), own.get(id)];
    return {
      account,
      name,
      subject: subject ?? '',
      ours: mine?.value,
      other: theirs?.value,
      same: theirs && mine ? !different.has(id) : null,
      reason: mine?.reason ?? theirs?.reason,
    };
  });
  await db.query('begin');
  try {
    await db.query('delete from figure where day = $1 and portfolio = $2', [day, portfolio]);
    await db.query(
      `insert into figure (day, portfolio, account, name, subject, ours, other, same, reason)
       select $1, $2, account, name, subject, ours, other, same, reason
       from jsonb_to_recordset($3) as one (account text, name text, subject text, ours numeric, other numeric,
         same boolean, reason text)`,
      [day, portfolio, JSON.stringify(rows)],
    );
    await db.query('commit');
  } catch (error) {
    await db.query('rollback').catch(() => {});
    throw error;
  }
  const differ: Record<string, number> = {};
  for (const { name } of differences) differ[name] = (differ[name] ?? 0) + 1;
  return {
    day: Number(day.replaceAll('-', '')),
    compared,
    same,
    different: differences.length,
    onlyOther: onlyOther.length,
    onlyOurs: onlyOurs.length,
    differ,
  };
}
