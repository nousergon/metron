import { isIPv4 } from 'node:net';
import { Client, types } from 'pg';

export type Db = {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Row[] }>;
};

export const parsers = {
  [types.builtins.NUMERIC]: Number,
  [types.builtins.DATE]: (day: string) => day,
};

/**
 * One connection, so a transaction and its lock stay together. `patience` is how many milliseconds a query may take.
 * Without it a query can wait, as an import does for the one before it.
 */
export async function open(url: string, patience?: number): Promise<Db & { end(): Promise<void> }> {
  const address = new URL(url);
  const host = address.searchParams.getAll('host').at(-1) || address.hostname;
  const local = host === 'localhost' || host === '[::1]' || host === '::1' || (isIPv4(host) && host.startsWith('127.'));
  address.searchParams.set('sslmode', local ? 'disable' : 'verify-full');

  const client = new Client({
    connectionString: address.href,
    connectionTimeoutMillis: 10_000,
    query_timeout: patience,
  });
  // An idle disconnect also marks the client unusable; the next query rejects.
  // Do not let an unhandled connection event print the server's error details.
  client.on('error', () => {});
  for (const [oid, parse] of Object.entries(parsers)) client.setTypeParser(Number(oid), parse);
  await client.connect();
  return client;
}
