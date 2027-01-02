import type { Transaction } from '../../core/transactions.ts';

const pageSize = 50;

/** One page of them, the newest first. A page that doesn't exist is the last one. */
export function transactionPage(transactions: readonly Transaction[], asked: string | readonly string[] = '1') {
  const pages = Math.max(1, Math.ceil(transactions.length / pageSize));
  const number = Number(asked);
  const page = Number.isInteger(number) && number >= 1 ? Math.min(number, pages) : pages;
  return { page, pages, rows: transactions.toReversed().slice((page - 1) * pageSize, page * pageSize) };
}
