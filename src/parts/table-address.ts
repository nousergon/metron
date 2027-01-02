export type Query = Readonly<Record<string, string | readonly string[] | undefined>>;

type Sort = { column: string; direction: 'asc' | 'desc' };

const sortName = 'sort';
const directionName = 'direction';
const foldedName = 'folded';
/** Names the field of a link that the next visit begins with. */
export const keepName = 'keep';

/** What every link to another page or view keeps of the address. */
export function selection({ portfolio, accounts }: Query): Query {
  return { portfolio, accounts };
}

export function readTableAddress(query: Query) {
  const column = query[sortName];
  const direction = query[directionName];
  const folded = query[foldedName];
  const sort: Sort | undefined =
    typeof column === 'string' && column && (direction === 'asc' || direction === 'desc')
      ? { column, direction }
      : undefined;
  return { sort, folded: new Set(typeof folded === 'string' ? [folded] : folded) };
}

export function queryParams(query: Query) {
  const params = new URLSearchParams();
  for (const [name, values] of Object.entries(query)) {
    if (typeof values === 'string') params.append(name, values);
    else for (const value of values ?? []) params.append(name, value);
  }
  return params;
}

export function writeTableAddress(query: Query, change: { sort: Sort } | { section: string }) {
  const params = queryParams(query);
  if ('sort' in change) {
    params.set(sortName, change.sort.column);
    params.set(directionName, change.sort.direction);
  } else if (params.has(foldedName, change.section)) {
    params.delete(foldedName, change.section);
  } else {
    params.append(foldedName, change.section);
  }
  return `?${params}`;
}
