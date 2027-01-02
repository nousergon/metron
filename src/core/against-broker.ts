/** What a broker reports of one account, against what the transactions and the closes say. */
import type { Statement } from '../data/statement.ts';
import { sameShares } from './broker-lots.ts';
import { lots } from './lots.ts';
import { rateOf } from './values.ts';

type Result = 'same' | 'different' | 'unknown';
export type AgainstBroker = {
  symbol: string;
  kind: 'shares' | 'value' | 'cost';
  ours: number | null;
  broker: number | null;
  result: Result;
};
type Close = { day: string; close: number; currency: string };

/** A broker's price can be of another minute than the close. */
const VALUE_LIMIT = 0.01;
/** A difference of exactly the limit is the same, and multiplying can make it look larger by less than this part. */
const ARITHMETIC = 1e-9;

function sameValue(ours: number, broker: number) {
  return Math.abs(ours - broker) <= Math.abs(broker) * (VALUE_LIMIT + ARITHMETIC);
}

function totalCost(rows: { cost: number | null; currency: string }[], currency: string | undefined) {
  if (!rows.length) return null;
  let total = 0;
  for (const one of rows) {
    if (one.cost === null || one.currency !== currency) return null;
    total += one.cost;
  }
  return Number.isFinite(total) ? total : null;
}

function sameCost(ours: number, broker: number) {
  const limit = Math.max(1, Math.abs(broker) / 1000);
  return Math.abs(ours - broker) <= limit * (1 + ARITHMETIC);
}

function row(
  symbol: string,
  kind: AgainstBroker['kind'],
  ours: number | null,
  broker: number | null,
  same: (ours: number, broker: number) => boolean,
): AgainstBroker {
  if (ours === null || broker === null) return { symbol, kind, ours, broker, result: 'unknown' };
  return { symbol, kind, ours, broker, result: same(ours, broker) ? 'same' : 'different' };
}

/** Three rows for each symbol that the broker or the transactions have now. Values and costs are in the currency of the holding. */
export function againstBroker(
  { day, holdings, transactions }: Statement,
  closes: Readonly<Record<string, Close | undefined>>,
): AgainstBroker[] {
  // Only a complete list says what the broker doesn't have.
  if (!holdings.complete) return [];
  const { open, incomplete } = lots(transactions);
  const known = new Set(transactions.flatMap((one) => ('symbol' in one && one.symbol ? [one.symbol] : [])));
  for (const { symbol } of incomplete) known.delete(symbol);
  const ours = Map.groupBy(open, (lot) => lot.symbol);
  const theirs = Map.groupBy(holdings.rows, (one) => one.symbol);

  return [...new Set([...theirs.keys(), ...ours.keys()])].sort().flatMap((symbol) => {
    const held = theirs.get(symbol) ?? [];
    const shares = held.reduce((sum, { quantity }) => sum + quantity, 0);
    const group = ours.get(symbol) ?? [];
    const fromTransactions = group.reduce((sum, { quantity }) => sum + quantity, 0);
    const close = Object.hasOwn(closes, symbol) ? closes[symbol] : undefined;
    const priced =
      close?.day === day && close.close > 0 && held.length > 0 && held.every((one) => one.currency === close.currency);
    const value = held.length
      ? held.reduce<number | null>((sum, one) => (sum === null || one.value === null ? null : sum + one.value), 0)
      : null;
    // A symbol that the broker lacks differs by any part of a share: nothing was rounded there.
    const same = (one: number, other: number) => held.length > 0 && sameShares(one, other);
    const compared = row(symbol, 'shares', known.has(symbol) ? fromTransactions : null, shares, same);
    const currency = held[0]?.currency;
    const cost = compared.result === 'same' ? totalCost(group, currency) : null;
    return [
      compared,
      row(symbol, 'value', priced ? shares * close.close : null, value, sameValue),
      row(symbol, 'cost', cost, totalCost(held, currency), sameCost),
    ];
  });
}

/**
 * Whether the broker's values of the holdings and the cash add up to what it says that the account is worth. All are of
 * one answer, so neither a price nor a trade of another hour makes a difference, but a missing amount of cash does.
 */
export function totalAgainstBroker(
  { holdings, cash, total }: Statement,
  rates: Readonly<Record<string, number | undefined>>,
): Result {
  if (!total || !cash || !holdings.complete) return 'unknown';
  const inDollars = ({ currency, amount }: { currency: string; amount: number | null }) => {
    const rate = rateOf(currency, rates);
    return rate === null || amount === null ? null : amount * rate;
  };
  const broker = inDollars(total);
  const ours = [...holdings.rows.map(({ currency, value }) => ({ currency, amount: value })), ...cash]
    .map(inDollars)
    .reduce((sum, one) => (sum === null || one === null ? null : sum + one), 0);
  if (ours === null || broker === null) return 'unknown';
  return sameValue(ours, broker) ? 'same' : 'different';
}
