import { accountId, isLongEnough } from '../brokers/account-id.ts';
import { isTaxType } from '../data/statement.ts';
import type { Db } from '../store/db.ts';
import { lockAccountInput } from '../store/take-in.ts';

/** Names the field that is wrong and never its value, which can be the number of an account. */
export class AccountError extends Error {}

const fields = ['source', 'number', 'portfolio', 'name', 'taxType'] as const;
type Field = (typeof fields)[number];

function wrong(field: string) {
  return new AccountError(`Error: account ${field}`);
}

function readAccount(input: string) {
  let row: unknown;
  try {
    row = JSON.parse(input);
  } catch {
    throw wrong('input');
  }
  if (typeof row !== 'object' || row === null || Array.isArray(row)) throw wrong('input');
  // The name of an unknown field isn't repeated: it can be the number.
  if (Object.keys(row).some((name) => !fields.includes(name as Field))) throw wrong('unknown field');
  const text = (field: Field) => {
    const value = (row as Partial<Record<Field, unknown>>)[field];
    // Postgres can't store every text that JSON can hold, such as a zero character.
    if (typeof value !== 'string' || !value || value !== value.trim()) throw wrong(field);
    if (/\p{Cc}/u.test(value) || !value.isWellFormed()) throw wrong(field);
    return value;
  };
  // Everything is checked before the database sees it. Its log can keep a row that it refuses, and here that has a name.
  const source = text('source');
  // The only one that `sync` reads. An account that nothing fills would keep `evening` from recording the others.
  if (source !== 'flex') throw wrong('source');
  const taxType = 'taxType' in row ? row.taxType : undefined;
  if (!isTaxType(taxType)) throw wrong('taxType');
  const number = text('number');
  // As the broker writes it. Any other makes the id of an account that the broker doesn't have.
  if (!/^[A-Z0-9]+$/.test(number)) throw wrong('number');
  /** Whether its characters are there in their order, whatever stands between them. */
  const holdsNumber = (value: string) => {
    let found = 0;
    // Taken apart, so that an accent doesn't hide the letter under it.
    for (const one of value.normalize('NFKD').toUpperCase()) if (one === number[found]) found++;
    return found === number.length;
  };
  const stored = (field: 'portfolio' | 'name') => {
    const value = text(field);
    if (holdsNumber(value)) throw wrong(field);
    return value;
  };
  return { source, number, portfolio: stored('portfolio'), name: stored('name'), taxType };
}

/** Adds the account of a broker, or replaces its portfolio, name and tax type. Its number leaves only as the id. */
export async function addAccount(db: Db, input: string, key: string | undefined) {
  if (!key || !isLongEnough(key)) throw wrong('METRON_ACCOUNT_KEY');
  const { source, number, portfolio, name, taxType } = readAccount(input);
  await db.query('begin isolation level read committed');
  try {
    await lockAccountInput(db);
    const id = accountId(key, source, number);
    // `sync` leaves out an account of another source, so a success here would be a wrong one.
    const known = await db.query<{ source: string }>('select source from account where id = $1', [id]);
    if (known.rows.some((row) => row.source !== source)) throw wrong('source');
    const { rows } = await db.query<{ added: boolean }>(
      `insert into account (id, portfolio, name, tax_type, source) values ($1, $2, $3, $4, $5)
       on conflict (id) do update set portfolio = excluded.portfolio, name = excluded.name, tax_type = excluded.tax_type
         where (account.portfolio, account.name, account.tax_type)
           is distinct from (excluded.portfolio, excluded.name, excluded.tax_type)
       returning xmax = 0 as added`,
      [id, portfolio, name, taxType, source],
    );
    await db.query('commit');
    const added = rows.filter((row) => row.added).length;
    return { added, changed: rows.length - added };
  } catch (error) {
    await db.query('rollback').catch(() => {});
    throw error instanceof AccountError ? error : wrong('storing');
  }
}
