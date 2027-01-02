import type { Statement } from '../data/statement.ts';
import type { Db } from './db.ts';

type Value = string | number | boolean | null | undefined;
type Row = Record<string, Value> & { key: string; listed: string };
/** `on` is the day under which the broker listed it. `counted_on`, which only transactions have, is the first evening that has it. */
type Counted = Record<string, Value> & { key: string; on: string; listed: string | null; counted_on?: string | null };

/** What a broker says of a row. Its key isn't part of that: an answer can give the same row another one. */
const fields = {
  '"transaction"': [
    ...['date', 'currency', 'kind', 'symbol', 'quantity', 'price', 'amount', 'fees', 'ratio', 'cost_per_share'],
    ...['cost_per_share_explicit_null', 'market_value', 'acquired', 'to_amount', 'to_currency'],
  ],
  lot: ['symbol', 'acquired', 'closed', 'quantity', 'cost', 'proceeds', 'currency'],
};
/** A corrected row has these in common with the one in whose place it is. */
const place = ['on', 'date', 'kind', 'symbol', 'currency'];

function transactionRows(statement: Statement): Row[] {
  return statement.transactions.map((one) => ({
    key: one.key,
    listed: one.listed ?? one.date,
    date: one.date,
    currency: one.currency,
    kind: one.kind,
    symbol: 'symbol' in one ? one.symbol : undefined,
    quantity: 'quantity' in one ? one.quantity : undefined,
    price: 'price' in one ? one.price : undefined,
    amount: 'amount' in one ? one.amount : undefined,
    fees: 'fees' in one ? one.fees : undefined,
    ratio: 'ratio' in one ? one.ratio : undefined,
    cost_per_share: one.kind === 'transfer-in' ? one.costPerShare : undefined,
    cost_per_share_explicit_null: one.kind === 'transfer-in' && one.costPerShare === null,
    market_value: 'marketValue' in one ? one.marketValue : undefined,
    acquired: one.kind === 'transfer-in' ? one.acquired : undefined,
    to_amount: one.kind === 'exchange' ? one.toAmount : undefined,
    to_currency: one.kind === 'exchange' ? one.toCurrency : undefined,
  }));
}

/**
 * Puts the transactions and sold lots of an answer in the place of those stored under the days that it covers. An
 * `older` answer only gives the days of which nothing is known yet.
 */
export async function replaceHistory(db: Db, statement: Statement, older: boolean) {
  const counts = { transactions: 0, lots: 0, differed: 0 };
  const { covers, transactionsComplete = true } = statement;
  const account = statement.account.id;
  // Without the days that it covers, nobody knows what the answer leaves out.
  if (!covers) return counts;
  // An earlier release didn't keep the days, nor under which one a row was listed. What it stored is known from the
  // first of these rows to the last.
  const { rows: spans } = await db.query<{ from: string; until: string; news: boolean | null }>(
    `select lower(span) as "from", upper(span) as until, (known or lower(span) >= upper(seen))
       and exists (select from evening where account = $1 and origin = 'own') as news
     from statement, lateral (
       select case when min(date) is null then history
         else history + datemultirange(daterange(min(date), max(date), '[]')) end
       from (
         select date from "transaction" where account = $1 and listed is null
         union all select closed from lot where account = $1 and listed is null
       ) as earlier
     ) as before (seen), lateral (select datemultirange(daterange($2, $3, '[]'))) as covers (days), lateral (
       select unnest(days * seen), true where not $4 union all select unnest(days - seen), false
     ) as part (span, known)
     where account = $1`,
    [account, covers.from, covers.to, older],
  );
  const spanOf = (on: string) => spans.find(({ from, until }) => on >= from && on < until);

  async function replace(table: keyof typeof fields, own: 'date' | 'closed', all: Row[]) {
    const names = fields[table];
    const listed = all.flatMap((row): Counted[] => {
      const span = spanOf(row.listed);
      if (!span) return [];
      // The evenings so far lack what is new on a day that was known, or after all of those, and the shares lack what
      // is later than they are. So it counts from the first evening that has it. Everything else was in the shares
      // before, and counts on its own day.
      const late = span.news || String(row[own]) > statement.day;
      return [{ ...row, on: row.listed, counted_on: late ? null : String(row[own]) }];
    });
    const { rows: stored } = await db.query<Counted>(
      `select *, coalesce(listed, ${own}) as on from ${table} where account = $1 and ${own} is not null`,
      [account],
    );
    // Of those that say the same, the one that counted first stays first.
    stored.sort((a, b) => ((a.counted_on ?? '9999') < (b.counted_on ?? '9999') ? -1 : 1));
    const covered = stored.filter(({ on }) => spanOf(on));

    /** The stored rows that are replaced, and the listed ones that are in the place of one. */
    const done = new Set<Counted>();
    const say = (row: Counted, some: string[]) => JSON.stringify(some.map((name) => row[name] ?? null));
    /** Lets each of these stored rows be replaced by a listed one that has these fields in common with it. */
    function pair(rows: Counted[], common: string[]) {
      const free = Map.groupBy(
        listed.filter((row) => !done.has(row)),
        (row) => say(row, common),
      );
      for (const old of rows) {
        const candidates = done.has(old) ? [] : (free.get(say(old, common)) ?? []);
        const equal = (row: Counted) =>
          ['key', ...names].filter((name) => say(row, [name]) === say(old, [name])).length;
        const [first] = candidates;
        const row = first && common === place ? candidates.reduce((a, b) => (equal(b) > equal(a) ? b : a)) : first;
        if (!row) continue;
        candidates.splice(candidates.indexOf(row), 1);
        row.counted_on = old.counted_on ?? null;
        done.add(old).add(row);
      }
      return listed.filter((row) => !done.has(row)).length;
    }
    pair(covered, ['on', ...names]);
    const added = pair(
      stored.filter((row) => row.listed === null),
      names,
    );
    pair(covered, place);
    // If a part of the answer could not be read, what it seems to lack may be in there.
    const gone = transactionsComplete ? covered.filter((row) => !done.has(row)) : [];
    const fresh = listed.filter((row) => !done.has(row)).length;
    counts.differed += added - fresh + gone.length;

    for (const row of gone) done.add(row);
    const replaced = stored.filter((row) => done.has(row));
    await db.query(`delete from ${table} where account = $1 and key = any($2)`, [
      account,
      replaced.map(({ key }) => key),
    ]);
    // A key of the broker stays, so that an earlier release knows the row again. It can be that of a row of other days.
    const taken = new Set(stored.filter((row) => !done.has(row)).map(({ key }) => key));
    const values = listed.map((row) => {
      let { key } = row;
      for (let count = 2; taken.has(key); count++) key = `${row.key}:${count}`;
      taken.add(key);
      return { ...row, account, key };
    });
    const columns = ['account', 'key', 'listed', ...names, ...(table === 'lot' ? [] : ['counted_on'])];
    await db.query(
      `insert into ${table} (${columns}) select ${columns} from jsonb_populate_recordset(null::${table}, $1)`,
      [JSON.stringify(values)],
    );
    return added;
  }

  counts.transactions = await replace('"transaction"', 'date', transactionRows(statement));
  const lots = statement.closedLots.map(({ key, listed, ...row }) => {
    return { ...row, key: `sold:${key}`, listed: listed ?? row.closed };
  });
  counts.lots = await replace('lot', 'closed', lots);
  await db.query(
    `update statement set history = history + datemultirange(daterange($2, $3, '[]')) where account = $1`,
    [account, covers.from, covers.to],
  );
  return counts;
}
