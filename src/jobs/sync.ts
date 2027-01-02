import { accountId, isLongEnough } from '../brokers/account-id.ts';
import { readReport } from '../brokers/flex.ts';
import { ExpiredTokenError, fetchReport } from '../brokers/flex-fetch.ts';
import { connect, fetchAccount, readAccount } from '../brokers/snaptrade.ts';
import type { Statement } from '../data/statement.ts';
import type { Db } from '../store/db.ts';
import { hold, takeIn } from '../store/take-in.ts';

/** A count that a failure left unknown is null, not zero. */
type Result = {
  complete: number | null;
  incomplete: number | null;
  unknown: number | null;
  differed: number | null;
  failure: string | null;
};
type Settings = Record<string, string | undefined>;
type Account = Statement['account'];
type Read = { statements: (Statement & { transactionsComplete: boolean })[]; unknown: number; failure: string | null };
type Source = { name: string; listsLots: boolean };

const noAccount = 'no known account';

function failure(kind: string): Result {
  return { complete: null, incomplete: null, unknown: null, differed: null, failure: kind };
}

/** What went wrong before any broker was asked, for each of them. */
export function failed(kind: string) {
  return { flex: failure(kind), snaptrade: failure(kind) };
}

/** Errors can hold private data: only the step that failed leaves. */
async function steps(work: (at: (step: string) => void) => Promise<Result>): Promise<Result> {
  let at = 'settings';
  try {
    return await work((step) => {
      at = step;
    });
  } catch (error) {
    return failure(error instanceof ExpiredTokenError ? 'expired' : at);
  }
}

function accountKey({ METRON_ACCOUNT_KEY: key }: Settings, at: (step: string) => void) {
  if (!key) throw new Error();
  at('short key');
  if (!isLongEnough(key)) throw new Error();
  return key;
}

async function accountsOf(db: Db, { name }: Source) {
  const { rows } = await db.query<Account>(
    'select id, portfolio, name, tax_type as "taxType" from account where source = $1',
    [name],
  );
  return new Map(rows.map((account) => [account.id, account]));
}

/** Stores the statements of the accounts that are in the table for this source, and counts the complete ones. */
async function storeAll(
  db: Db,
  at: (step: string) => void,
  source: Source,
  read: (accounts: ReadonlyMap<string, Account>) => Read,
): Promise<Result> {
  at('accounts');
  return await hold(db, 'take-in', async () => {
    const accounts = await accountsOf(db, source);
    at('report');
    const { statements, unknown, failure } = read(accounts);
    if (!statements.length) return { complete: 0, incomplete: accounts.size, unknown, differed: 0, failure };
    at('store');
    // One input is one transaction: all statements are stored or none.
    const store = (some: Statement[]) => takeIn(db, some.map((one) => JSON.stringify(one)).join('\n'));
    const { differed } = await store(statements);
    at('check');
    const { rows } = await db.query<{ account: string; day: string }>(
      `select account, day from statement
       where holdings_complete and (lots_complete or not $1) and cash is not null`,
      [source.listsLots],
    );
    // The day of each account of which everything is stored.
    const stored = new Map(rows.map(({ account, day }) => [account, day]));
    const known = ({ holdings, openLots, cash }: Statement) =>
      holdings.complete && (openLots.complete || !source.listsLots) && cash !== null;
    let complete = 0;
    for (const id of accounts.keys()) {
      const own = statements.filter((one) => one.account.id === id);
      // The report may be older than what is stored: both must speak of the same day. Each can know more than the other,
      // because take-in keeps an answer from earlier that day if the new one lacks a part of it. So both must be whole.
      const newest = own.filter((one) => one.day === stored.get(id));
      if (!newest.length || !newest.every(known) || !own.every((one) => one.transactionsComplete)) continue;
      // Storing the same again changes nothing, and tells whether the differing history is this account's.
      if (differed && (await store(own)).differed) continue;
      complete += 1;
    }
    return { complete, incomplete: accounts.size - complete, unknown, differed, failure };
  });
}

function syncFlex(db: Db, settings: Settings, fetch: typeof fetchReport) {
  return steps(async (at) => {
    const { METRON_FLEX_TOKEN: token, METRON_FLEX_QUERY: query } = settings;
    if (!token || !query) throw new Error();
    const key = accountKey(settings, at);
    at('fetch');
    const xml = await fetch(token, query);
    return storeAll(db, at, { name: 'flex', listsLots: true }, (accounts) => {
      const report = readReport(xml, (number) => accounts.get(accountId(key, 'flex', number)));
      return { ...report, failure: report.statements.length ? null : noAccount };
    });
  });
}

async function syncSnaptrade(db: Db, settings: Settings, open: typeof connect): Promise<Result | 'skipped'> {
  const {
    METRON_SNAPTRADE_CLIENT: clientId,
    METRON_SNAPTRADE_KEY: consumerKey,
    METRON_SNAPTRADE_USER: userId,
    METRON_SNAPTRADE_SECRET: userSecret,
  } = settings;
  if (![clientId, consumerKey, userId, userSecret].some(Boolean)) return 'skipped';
  return steps(async (at) => {
    if (!clientId || !consumerKey || !userId || !userSecret) throw new Error();
    const key = accountKey(settings, at);
    const source = { name: 'snaptrade', listsLots: false };
    at('accounts');
    const wanted = await accountsOf(db, source);
    at('fetch');
    const client = open(clientId, consumerKey);
    const user = { userId, userSecret };
    const { data } = await client.accountInformation.listUserAccounts(user);
    const listed = new Map(data.map((one) => [accountId(key, 'snaptrade', one.id), one.id]));
    const answers = new Map<string, Awaited<ReturnType<typeof fetchAccount>>>();
    for (const [id, number] of listed) {
      if (wanted.has(id)) answers.set(id, await fetchAccount(client, { ...user, accountId: number }));
    }
    return storeAll(db, at, source, (accounts) => {
      const drafts = [...answers].flatMap(([id, answer]) => {
        const account = accounts.get(id);
        return account ? [{ ...readAccount(answer, account), account }] : [];
      });
      const unknown = [...listed.keys()].filter((id) => !accounts.has(id)).length;
      // Without a full and fresh list of the holdings an account keeps what it has: the day may be that of the last one.
      const statements = drafts.filter((one) => one.holdings.complete);
      const failure = drafts.some((one) => one.error) ? 'account' : drafts.length ? null : noAccount;
      return { statements, unknown, failure };
    });
  });
}

/** Stores what each broker reports, on a connection dedicated to this run. One that fails doesn't stop the other. */
export async function sync(
  db: Db,
  settings: Settings,
  fetch: typeof fetchReport = fetchReport,
  open: typeof connect = connect,
) {
  // A second run waits before it asks the brokers, so what it stores is never older than what is there.
  return hold(db, 'sync', async () => ({
    flex: await syncFlex(db, settings, fetch),
    snaptrade: await syncSnaptrade(db, settings, open),
  }));
}
