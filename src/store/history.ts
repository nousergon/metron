import type { Statement } from '../data/statement.ts';
import type { Db } from './db.ts';

type Value = string | number | boolean | null | undefined;
type Row = Record<string, Value> & { listed: string };
/** `counted_on` is the day of the first evening that has the row. Only transactions have it. */
type Counted = Row & { counted_on?: string | null };

/** What a broker says of a row. Two with the same are interchangeable, so neither needs a name to be known by. */
const fields = {
  '"transaction"': [
    ...['date', 'currency', 'kind', 'symbol', 'quantity', 'price', 'amount', 'fees', 'ratio', 'cost_per_share'],
    ...['cost_per_share_explicit_null', 'market_value', 'acquired', 'to_amount', 'to_currency'],
  ],
  lot: ['symbol', 'acquired', 'closed', 'quantity', 'cost', 'proceeds', 'currency'],
};

const text = (row: Record<string, Value>, names: string[]) => JSON.stringify(names.map((name) => row[name] ?? null));

/** Takes the rows that say the same out of both lists. `meet` gets each pair. */
function without<Stored, Listed>(
  stored: Stored[],
  listed: Listed[],
  say: (row: Stored | Listed) => string,
  meet: (stored: Stored, listed: Listed) => void,
) {
  const left = Map.groupBy(stored, say);
  const fresh = listed.filter((row) => {
    const one = left.get(say(row))?.shift();
    if (one) meet(one, row);
    return !one;
  });
  return { gone: [...left.values()].flat(), fresh };
}

function transactionRows(statement: Statement): Row[] {
  return statement.transactions.map((one) => ({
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
  const { covers } = statement;
  const account = statement.account.id;
  // Without the days that it covers, nobody knows what the answer leaves out.
  if (!covers) return counts;
  const { rows: spans } = await db.query<{ from: string; until: string; news: boolean | null }>(
    `select lower(span) as "from", upper(span) as until, (known or lower(span) >= upper(history))
       and exists (select from evening where account = $1 and origin = 'own') as news
     from statement, lateral (select datemultirange(daterange($2, $3, '[]'))) as covers (days), lateral (
       select unnest(days * history), true where not $4 union all select unnest(days - history), false
     ) as part (span, known)
     where account = $1`,
    [account, covers.from, covers.to, older],
  );

  async function replace(table: keyof typeof fields, prefix: string, all: Row[], is: string) {
    let added = 0;
    for (const { from, until, news } of spans) {
      const { rows: stored } = await db.query<Counted>(
        `delete from ${table} where account = $1 and ${is} >= $2 and ${is} < $3 returning *`,
        [account, from, until],
      );
      const rows: Counted[] = all
        .filter(({ listed }) => listed >= from && listed < until)
        // The evenings so far lack what is new on a day that was known, or after all of those, and the shares lack what
        // is later than they are. So it counts from the first evening that has it. Everything else was in the shares
        // before, and counts on its own day.
        .map((row) => ({ ...row, counted_on: news || String(row.date) > statement.day ? null : row.date }) as Counted);
      const keep = (old: Counted, row: Counted) => {
        row.counted_on = old.counted_on ?? null;
      };
      // Of those that say the same, the one that counted first stays first.
      stored.sort((a, b) => (a.counted_on ?? '~').localeCompare(b.counted_on ?? '~'));
      const { gone, fresh } = without(stored, rows, (row) => text(row, fields[table]), keep);
      // A corrected row counts when the one did in whose place it is.
      const place = (row: Record<string, Value>) => text(row, ['date', 'kind', 'symbol', 'currency']);
      const before = Map.groupBy(gone, place);
      for (const row of fresh) {
        const [old] = before.get(place(row)) ?? [];
        if (old) keep(old, row);
      }
      added += fresh.length;
      counts.differed += gone.length;
      const columns = ['account', 'key', 'listed', ...fields[table], ...(table === 'lot' ? [] : ['counted_on'])];
      const placed = new Map<string, number>();
      const values = rows.map((row) => {
        const index = placed.get(row.listed) ?? 0;
        placed.set(row.listed, index + 1);
        // The order of an answer within a day is the only one there is.
        return { ...row, account, key: `${prefix}${row.listed}:${String(index).padStart(6, '0')}` };
      });
      await db.query(
        `insert into ${table} (${columns}) select ${columns} from jsonb_populate_recordset(null::${table}, $1)`,
        [JSON.stringify(values)],
      );
    }
    return added;
  }

  counts.transactions = await replace('"transaction"', '', transactionRows(statement), 'coalesce(listed, date)');
  const lots = statement.closedLots.map(({ key: _, listed, ...row }) => ({ ...row, listed: listed ?? row.closed }));
  counts.lots = await replace('lot', 'sold:', lots, 'coalesce(listed, closed)');
  await db.query(
    `update statement set history = history + datemultirange(daterange($2, $3, '[]')) where account = $1`,
    [account, covers.from, covers.to],
  );
  return counts;
}
