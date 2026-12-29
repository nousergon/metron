import { evening } from '../core/evening.ts';
import type { Close } from '../core/values.ts';
import { type History, history, rate } from '../data/market.ts';
import type { Statement } from '../data/statement.ts';
import type { Db } from '../store/db.ts';
import { lockAccountInput } from '../store/take-in.ts';

type Account = { id: string; cash: Statement['cash']; holdings_complete: boolean | null; holdings_day: string | null };
type Holding = Statement['holdings']['rows'][number];
type Transaction = { key: string; date: string };

const benchmark = 'SPY';

function usable(row: Close | undefined): row is Close {
  return row !== undefined && Number.isFinite(row.close) && row.close > 0;
}

function closeOn(prices: History | null, day: string): Close | undefined {
  const row = prices?.rows.find((one) => one.day === day);
  return usable(row) ? row : undefined;
}

export class EveningJobError extends Error {}

/** Record the latest market day on a connection dedicated to this run. */
export async function recordEvening(db: Db, market: string) {
  let at = 'starting transaction';
  try {
    await db.query('begin isolation level read committed');
    await lockAccountInput(db);
    at = 'market day';
    const spy = await history(market, benchmark);
    const last = spy?.rows.at(-1);
    if (!spy || !usable(last)) throw new Error();
    const { day } = last;
    const date = new Date(day);
    if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== day) throw new Error();

    at = 'checking recorded day';
    const { rows: newer } = await db.query("select 1 from evening where origin = 'own' and day > $1 limit 1", [day]);
    if (newer.length) throw new Error();

    at = 'reading account snapshots';
    const { rows: accounts } = await db.query<Account>(
      `select id, cash, holdings_complete, holdings_day from account
       left join statement on statement.account = account.id order by id`,
    );
    if (!accounts.length || accounts.some((account) => !account.holdings_complete || !account.holdings_day)) {
      throw new Error();
    }
    // Keep only this day's close, including a cached miss, not the full history of each holding.
    const prices = new Map<string, { currency: string | undefined; close: Close | undefined }>([
      [benchmark, { currency: spy.currency, close: last }],
    ]);
    const rates = new Map<string, number | undefined>();
    const results: { id: string; result: ReturnType<typeof evening> }[] = [];
    let holdings = 0;
    let missingCloses = 0;
    let withoutPrice = 0;
    for (const { id, cash, holdings_day } of accounts) {
      at = 'reading account snapshots';
      const { rows } = await db.query<Holding>(
        'select symbol, quantity, cost, currency, value from holding where account = $1 order by symbol',
        [id],
      );
      const { rows: transactions } = await db.query<Transaction>(
        'select key, date from "transaction" where account = $1 and counted_on is null',
        [id],
      );
      at = 'reading market closes';
      const closes = new Map<string, Close>();
      for (const { symbol, currency } of rows) {
        if (!prices.has(symbol)) {
          const file = await history(market, symbol);
          prices.set(symbol, { currency: file?.currency, close: closeOn(file, day) });
        }
        const price = prices.get(symbol);
        holdings += 1;
        if (price?.close && price.currency === currency) closes.set(symbol, price.close);
        else missingCloses += 1;
      }
      at = 'reading exchange rates';
      for (const { currency } of [...rows, ...(cash ?? [])]) {
        if (currency !== 'USD' && !rates.has(currency))
          rates.set(currency, closeOn(await rate(market, currency), day)?.close);
      }
      at = 'valuing account';
      const result = evening({
        day,
        holdings: rows.map(({ value, ...holding }) =>
          value === null || holdings_day === null
            ? holding
            : { ...holding, brokerValue: value, brokerDay: holdings_day },
        ),
        cash,
        transactions,
        closes: Object.fromEntries(closes),
        rates: Object.fromEntries(rates),
      });
      withoutPrice += result.withoutPrice.length;
      results.push({ id, result });
    }
    at = 'waiting for market closes';
    if (missingCloses > holdings / 2) throw new Error();

    at = 'writing evenings';
    for (const {
      id,
      result: { value, cost, cash, shares, withoutPrice, counted },
    } of results) {
      if (counted.length) {
        await db.query('update "transaction" set counted_on = $2 where account = $1 and key = any($3::text[])', [
          id,
          day,
          counted,
        ]);
      }
      await db.query(
        `insert into evening (account, day, value, cost, cash, shares, without_price, origin)
         values ($1, $2, $3, $4, $5, $6, $7, 'own')
         on conflict (account, day) do update set value = excluded.value, cost = excluded.cost, cash = excluded.cash,
           shares = excluded.shares, without_price = excluded.without_price, origin = excluded.origin`,
        [id, day, value, cost, cash, JSON.stringify(shares), withoutPrice],
      );
    }
    at = 'committing transaction';
    await db.query('commit');
    return { day: Number(day.replaceAll('-', '')), accounts: results.length, withoutPrice };
  } catch (error) {
    await db.query('rollback').catch(() => {});
    throw new EveningJobError(`${error instanceof TypeError ? 'TypeError' : 'Error'}: evening ${at}`);
  }
}
