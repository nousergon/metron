import { accountId } from '../brokers/account-id.ts';
import { readReport } from '../brokers/flex.ts';
import { ExpiredTokenError, fetchReport } from '../brokers/flex-fetch.ts';
import type { Statement } from '../data/statement.ts';
import type { Db } from '../store/db.ts';
import { takeIn } from '../store/take-in.ts';

/** A count that a failure left unknown is null, not zero. */
type Result = {
  complete: number | null;
  incomplete: number | null;
  unknown: number | null;
  failure: string | null;
};

export function failed(failure: string, unknown: number | null = null): Result {
  return { complete: null, incomplete: null, unknown, failure };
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
    if (key.length < 32) throw new Error();
    at = 'fetch';
    const xml = await fetch(token, query);
    // Read the accounts after the wait for the broker, so a change made meanwhile is not undone.
    at = 'accounts';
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
    await takeIn(db, report.statements.map((one) => JSON.stringify(one)).join('\n'));
    // An account that the report leaves out is not complete either.
    const complete = accounts.filter(({ id }) => {
      const own = report.statements.filter((one) => one.account.id === id);
      return (
        own.length > 0 &&
        own.every((one) => one.holdings.complete && one.openLots.complete && one.cash && one.transactionsComplete)
      );
    }).length;
    return { complete, incomplete: accounts.length - complete, unknown, failure: null };
  } catch (error) {
    return failed(error instanceof ExpiredTokenError ? 'expired' : at, unknown);
  }
}
