import { type Comparison, compare, type NamedFigure } from '../core/compare.ts';
import type { Db } from '../store/db.ts';
import { LIVE } from './figures.ts';

type Count = Record<'compared' | 'same' | 'different' | 'explained' | 'onlyOther' | 'onlyOurs', number>;

/** Live figures are compared by themselves: those of the evening of the same day stay as they are, and the reverse. */
const isLive = (name: string) => name.startsWith(LIVE);

function readFigure(line: string, portfolio: string, live: boolean): NamedFigure {
  const row = JSON.parse(line);
  const { account, name, subject, value, reason } = row;
  // An empty subject is how the table keeps a figure without one.
  const text = [row.portfolio, account, name, subject ?? 'none', reason ?? 'none'];
  if (!text.every((one) => typeof one === 'string' && one.trim()) || subject === undefined) throw new Error();
  if (row.portfolio !== portfolio || !(value === null || Number.isFinite(value))) throw new Error();
  if (isLive(name) !== live) throw new Error();
  return { portfolio, account, name, subject, value, ...(reason && { reason }) };
}

/** Another program's figures, one JSON line each. An error says nothing of the line, which is private. */
export function readFigures(input: string, portfolio: string, live = false): NamedFigure[] {
  try {
    // An empty line in between is no line that was read, so it fails like any other bad one.
    return input
      .replace(/\r?\n$/, '')
      .split('\n')
      .map((line) => readFigure(line, portfolio, live));
  } catch {
    throw new Error('A line is no figure of this portfolio');
  }
}

const key = ({ account, name, subject }: Comparison['onlyOurs'][number]) => JSON.stringify([account, name, subject]);

/** Figures of this name differ on purpose from this day on, in one account or, with an empty one, in all. */
export async function explain(db: Db, one: { name: string; account: string; from: string; reason: string }) {
  await db.query(
    `insert into explained (name, account, from_day, reason) values ($1, $2, $3, $4)
     on conflict (name, account, from_day) do update set reason = excluded.reason`,
    [one.name, one.account, one.from, one.reason],
  );
}

type Explanation = { name: string; account: string; from: string };

export async function explanations(db: Db): Promise<Explanation[]> {
  return (await db.query<Explanation>('select name, account, from_day as "from" from explained')).rows;
}

export function isExplained(known: readonly Explanation[], day: string, one: { name: string; account: string }) {
  return known.some(
    ({ name, account, from }) => name === one.name && from <= day && (!account || account === one.account),
  );
}

/**
 * Compares the figures of one evening, or the live ones of one day, and keeps both sides in place of an earlier
 * comparison of the same.
 */
export async function storeComparison(
  db: Db,
  { day, portfolio, other, ours }: { day: string; portfolio: string; other: NamedFigure[]; ours: NamedFigure[] },
): Promise<Count & { day: number; differ: Record<string, number> }> {
  const { compared, same, differences, onlyOther, onlyOurs } = compare(other, ours);
  // Two lists that share no name say nothing about each other, and must not replace a comparison that did.
  if (!compared) throw new Error('No figure is on both sides');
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
      side: theirs && mine ? 'both' : mine ? 'ours' : 'other',
      same: theirs && mine ? !different.has(id) : null,
      reason: mine?.reason ?? theirs?.reason,
    };
  });
  const known = await explanations(db);
  await db.query('begin');
  try {
    // A second run waits here, so that it replaces what the first one stored.
    await db.query(`select pg_advisory_xact_lock(hashtext('metron.compare'), hashtext($1))`, [portfolio]);
    const live = ours.some(({ name }) => isLive(name));
    await db.query(`delete from figure where day = $1 and portfolio = $2 and starts_with(name, $3) = $4`, [
      day,
      portfolio,
      LIVE,
      live,
    ]);
    await db.query(
      `insert into figure (day, portfolio, account, name, subject, ours, other, side, same, reason)
       select $1, $2, account, name, subject, ours, other, side, same, reason
       from jsonb_to_recordset($3) as one (account text, name text, subject text, ours numeric, other numeric,
         side text, same boolean, reason text)`,
      [day, portfolio, JSON.stringify(rows)],
    );
    await db.query('commit');
  } catch (error) {
    await db.query('rollback').catch(() => {});
    throw error;
  }
  const unexplained = differences.filter((one) => !isExplained(known, day, one));
  const differ: Record<string, number> = {};
  for (const { name } of unexplained) differ[name] = (differ[name] ?? 0) + 1;
  return {
    day: Number(day.replaceAll('-', '')),
    compared,
    same,
    different: unexplained.length,
    explained: differences.length - unexplained.length,
    onlyOther: onlyOther.length,
    onlyOurs: onlyOurs.length,
    differ,
  };
}
