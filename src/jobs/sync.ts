import { accountId } from '../brokers/account-id.ts';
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

export function failed(failure: string, unknown: number | null = null): Result {
  return { complete: null, incomplete: null, unknown, differed: null, failure };
}

/** Store the broker's report on a connection dedicated to this run. Errors can hold private data: only a kind leaves. */
export async function sync(
  db: Db,
  settings: Record<string, string | undefined>,
  fetch: typeof fetchReport = fetchReport,
): Promise<Result> {
  let unknown: number | null = null;
  let at = 'settings';
  try {
    const { METRON_FLEX_TOKEN: token, METRON_FLEX_QUERY: query, METRON_ACCOUNT_KEY: key } = settings;
    if (!token || !query || !key) throw new Error();
    at = 'short key';
    if ([...key].length < 32) throw new Error();
    at = 'fetch';
    const xml = await fetch(token, query);
    at = 'accounts';
    // Hold the lock from reading the accounts on, so a change made meanwhile is not undone.
    return await holdAccountInput(db, async () => {
      const { rows: accounts } = await db.query<Statement['account']>(
        `select id, portfolio, name, tax_type as "taxType" from account where source = 'flex'`,
      );
      at = 'report';
      const byId = new Map(accounts.map((account) => [account.id, account]));
      const report = readReport(xml, (number) => byId.get(accountId(key, number)));
      unknown = report.unknown;
      at = 'no known account';
      if (!report.statements.length) throw new Error();
      at = 'store';
      // One input is one transaction: all statements are stored or none.
      const store = (statements: Statement[]) => takeIn(db, statements.map((one) => JSON.stringify(one)).join('\n'));
      const { differed } = await store(report.statements);
      at = 'check';
      // A newer statement stays when the report is older, so what is stored decides.
      const { rows: stored } = await db.query<{ account: string }>(
        'select account from statement where holdings_complete and lots_complete and cash is not null',
      );
      let complete = 0;
      for (const { account } of stored) {
        const own = report.statements.filter((one) => one.account.id === account);
        // An account that the report leaves out is not complete either.
        if (!own.length || !own.every((one) => one.transactionsComplete)) continue;
        // Storing the same again adds nothing, and tells whether the differing history is this account's.
        if (differed && (await store(own)).differed) continue;
        complete += 1;
      }
      return { complete, incomplete: accounts.length - complete, unknown, differed, failure: null };
    });
  } catch (error) {
    return failed(error instanceof ExpiredTokenError ? 'expired' : at, unknown);
  }
}
