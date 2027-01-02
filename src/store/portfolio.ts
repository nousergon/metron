import type { Transaction } from '../core/transactions.ts';
import { readLine, type Statement } from '../data/statement.ts';
import type { Db } from './db.ts';

type Of<Row> = Row & { account: string };
type Account = {
  id: string;
  name: string;
  tax_type: Statement['account']['taxType'];
  source: string;
  day: string | null;
  cash: unknown;
  total: unknown;
  holdings_complete: boolean;
  lots_complete: boolean;
  holdings_day: string | null;
};
type StoredTransaction = Record<string, unknown> & { key: string; counted_on: string | null };
type Evening = {
  day: string;
  holdings: number | null;
  cash: number | null;
  shares: Record<string, number> | null;
};

export type StoredAccount = {
  account: Statement['account'];
  statement: Statement | null;
  /** The day of the holdings, which an incomplete later statement leaves behind. */
  holdingsDay: string | null;
  /** The transactions that count for returns, dated to the day on which they do. */
  counted: (Transaction & { key: string })[];
  evenings: Evening[];
};

/** A column without a value is a field the transaction doesn't have, except for a cost that is given as unknown. */
function transaction({ cost_per_share_explicit_null: unknownCost, ...row }: StoredTransaction) {
  return {
    ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)),
    ...(unknownCost ? { costPerShare: null } : {}),
  };
}

/** Everything stored of one portfolio, one entry per account, on a connection that is in no transaction. */
export async function load(db: Db, portfolio: string): Promise<StoredAccount[]> {
  async function rows<Row extends Record<string, unknown>>(text: string) {
    return (await db.query<Row>(text, [portfolio])).rows;
  }
  // One snapshot, so that a job that writes meanwhile can't mix two states.
  await db.query('begin isolation level repeatable read read only');
  try {
    const accounts = await rows<Account>(
      `select id, name, tax_type, source, day, cash, total, holdings_complete, lots_complete, holdings_day
       from account left join statement on statement.account = account.id where portfolio = $1 order by name, id`,
    );
    if (!accounts.length) throw new Error('The portfolio has no accounts');
    const ours = 'account in (select id from account where portfolio = $1)';
    const holdings = await rows<Of<Record<string, unknown>>>(
      `select account, symbol, quantity, cost, currency, value, name, kind from holding where ${ours} order by symbol`,
    );
    // What the owner entered stands in only for a cost that the broker didn't give.
    // The order within a day isn't stored. A split comes before the trades of its day, and shares arrive before they
    // leave, so that what was bought and sold on one day is there to be sold.
    const transactions = await rows<Of<StoredTransaction>>(
      `select own.account, key, own.date, currency, kind, own.symbol, quantity, price, amount, fees, ratio,
         coalesce(own.cost_per_share, entered.cost_per_share) as "costPerShare",
         cost_per_share_explicit_null and entered.cost_per_share is null as cost_per_share_explicit_null,
         market_value as "marketValue", coalesce(own.acquired, entered.acquired) as acquired,
         to_amount as "toAmount", to_currency as "toCurrency", counted_on
       from (select * from "transaction" where ${ours}) own left join entered_cost entered
         on kind = 'transfer-in' and own.cost_per_share is null
           and (entered.account, entered.symbol, entered.date) = (own.account, own.symbol, own.date)
       order by own.date, kind <> 'split', kind in ('sell', 'transfer-out'), key`,
    );
    const open = await rows<Of<Record<string, unknown>>>(
      `select account, symbol, acquired, quantity, cost, currency from lot
       where ${ours} and closed is null order by length(key), key`,
    );
    const closed = await rows<Of<Record<string, unknown>>>(
      `select account, substr(key, length('sold:') + 1) as key, symbol, acquired, closed, quantity, cost, proceeds,
         currency
       from lot where ${ours} and closed is not null order by closed, key`,
    );
    // Without the price of one holding the evening's sum is too low. An evening of another program doesn't say (null).
    const evenings = await rows<Of<Evening>>(
      `select account, day, case when cardinality(without_price) > 0 then null else value end as holdings, cash, shares
       from evening where ${ours} order by day`,
    );
    await db.query('commit');

    return accounts.map((one) => {
      const { id, name, tax_type, source, day, cash, total, holdings_complete, lots_complete, holdings_day } = one;
      const account = { id, portfolio, name, taxType: tax_type };
      const own = <Row>(all: Of<Row>[]) => all.filter((row) => row.account === id);
      const kept = own(transactions);
      const countedOn = new Map(kept.map(({ key, counted_on }) => [key, counted_on]));
      const line =
        day === null
          ? null
          : readLine({
              type: 'statement',
              source,
              day,
              account,
              holdings: { complete: holdings_complete, rows: own(holdings) },
              cash,
              total,
              transactions: kept.map(transaction),
              openLots: { complete: lots_complete, rows: own(open) },
              closedLots: own(closed),
            });
      const statement = line?.type === 'statement' ? line : null;
      const counted = (statement?.transactions ?? []).flatMap((one) => {
        const date = countedOn.get(one.key);
        return date ? [{ ...one, date }] : [];
      });
      return {
        account,
        statement,
        holdingsDay: holdings_day,
        counted: counted.sort((a, b) => a.date.localeCompare(b.date)),
        evenings: own(evenings).map(({ account: _, ...evening }) => evening),
      };
    });
  } catch (error) {
    await db.query('rollback').catch(() => {});
    throw error;
  }
}
