import { accountId, isLongEnough } from '../brokers/account-id.ts';
import { readReport } from '../brokers/flex.ts';
import { ExpiredTokenError, fetchReport } from '../brokers/flex-fetch.ts';
import type { Statement } from '../data/statement.ts';
import type { Db } from '../store/db.ts';
import { holdAccountInput, takeIn } from '../store/take-in.ts';

/** A count that a failure left unknown is null, not zero. */
type Result = {
  complete: number | null;
  incomplete: number | null;
  unknown: number | null;
  differed: number | null;
  failure: string | null;
};

export function failed(failure: string): Result {
  return { complete: null, incomplete: null, unknown: null, differed: null, failure };
}

const whole = ({ holdings, openLots, cash }: Statement) => holdings.complete && openLots.complete && cash !== null;

/** Store the broker's report on a connection dedicated to this run. Errors can hold private data: only a kind leaves. */
export async function sync(
  db: Db,
  settings: Record<string, string | undefined>,
  fetch: typeof fetchReport = fetchReport,
): Promise<Result> {
  let at = 'settings';
  try {
    const { METRON_FLEX_TOKEN: token, METRON_FLEX_QUERY: query, METRON_ACCOUNT_KEY: key } = settings;
    if (!token || !query || !key) throw new Error();
    at = 'short key';
    if (!isLongEnough(key)) throw new Error();
    at = 'fetch';
    const xml = await fetch(token, query);
    at = 'accounts';
    return await holdAccountInput(db, async () => {
      const { rows: accounts } = await db.query<Statement['account']>(
        `select id, portfolio, name, tax_type as "taxType" from account where source = 'flex'`,
      );
      at = 'report';
      const byId = new Map(accounts.map((account) => [account.id, account]));
      const { statements, unknown } = readReport(xml, (number) => byId.get(accountId(key, 'flex', number)));
      if (!statements.length) {
        return { complete: 0, incomplete: accounts.length, unknown, differed: 0, failure: 'no known account' };
      }
      at = 'store';
      // One input is one transaction: all statements are stored or none.
      const store = (some: Statement[]) => takeIn(db, some.map((one) => JSON.stringify(one)).join('\n'));
      const { differed } = await store(statements);
      at = 'check';
      const { rows } = await db.query<{ account: string; day: string }>('select account, day from statement');
      const stored = new Map(rows.map(({ account, day }) => [account, day]));
      let complete = 0;
      for (const { id } of accounts) {
        const own = statements.filter((one) => one.account.id === id);
        // The report may be older than what is stored: both must speak of the same day. What is stored can know more than
        // the report, from earlier that day.
        const newest = own.filter((one) => one.day === stored.get(id));
        if (!newest.length || !newest.every(whole) || !own.every((one) => one.transactionsComplete)) continue;
        // Storing the same again changes nothing, and tells whether the differing history is this account's.
        if (differed && (await store(own)).differed) continue;
        complete += 1;
      }
      return { complete, incomplete: accounts.length - complete, unknown, differed, failure: null };
    });
  } catch (error) {
    return failed(error instanceof ExpiredTokenError ? 'expired' : at);
  }
}
