import { keepName, type Query } from '../parts/table-address.ts';

// The addresses of the first page, and the fields of it that last until the next visit.
const paths = ['/', '/holdings'];
const fields = ['rows', 'prices'];

/** The word that a click chose for the next visit: its link names the field, and no other address does. */
export function chosen({ pathname, searchParams }: Pick<URL, 'pathname' | 'searchParams'>) {
  const name = searchParams.get(keepName);
  if (!paths.includes(pathname) || !name || !fields.includes(name)) return null;
  const [value, ...more] = searchParams.getAll(name);
  return value && !more.length && /^[a-z]{1,20}$/.test(value) ? { name, value } : null;
}

/** The address with what the last visit chose where it doesn't say. */
export function withLast(pathname: string, query: Query, cookie: (name: string) => string | undefined): Query {
  if (!paths.includes(pathname)) return query;
  return { ...Object.fromEntries(fields.map((name) => [name, cookie(name)])), ...query };
}
