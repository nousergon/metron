import { accountId, isLongEnough } from '../brokers/account-id.ts';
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
    // A space around the number would make the id of an account that no broker has.
    if (typeof value !== 'string' || !value || value !== value.trim()) throw wrong(field);
    return value;
  };
  return {
    source: text('source'),
    number: text('number'),
    portfolio: text('portfolio'),
    name: text('name'),
    taxType: 'taxType' in row && row.taxType === null ? null : text('taxType'),
  };
}

/** Adds the account of a broker, or replaces its portfolio, name and tax type. Its number leaves only as the id. */
export async function addAccount(db: Db, input: string, key: string | undefined) {
  if (!key || !isLongEnough(key)) throw wrong('METRON_ACCOUNT_KEY');
  const { source, number, portfolio, name, taxType } = readAccount(input);
  await db.query('begin isolation level read committed');
  try {
    await lockAccountInput(db);
    const { rows } = await db.query<{ added: boolean }>(
      `insert into account (id, portfolio, name, tax_type, source) values ($1, $2, $3, $4, $5)
       on conflict (id) do update set portfolio = excluded.portfolio, name = excluded.name, tax_type = excluded.tax_type
         where (account.portfolio, account.name, account.tax_type)
           is distinct from (excluded.portfolio, excluded.name, excluded.tax_type)
       returning xmax = 0 as added`,
      [accountId(key, source, number), portfolio, name, taxType, source],
    );
    await db.query('commit');
    const added = rows.filter((row) => row.added).length;
    return { added, changed: rows.length - added };
  } catch (error) {
    await db.query('rollback').catch(() => {});
    // Which sources and tax types there are stands in the table alone.
    const { constraint } = error as { constraint?: string };
    if (constraint === 'account_source_check') throw wrong('source');
    if (constraint === 'account_tax_type_check') throw wrong('taxType');
    throw wrong('storing');
  }
}
