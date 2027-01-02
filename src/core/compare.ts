/** Two lists of named figures of the same portfolio and evening, and what differs between them. */

export type NamedFigure = {
  portfolio: string;
  account: string;
  name: string;
  subject: string | null;
  value: number | null;
  reason?: string;
};

type Kind = 'shares' | 'money' | 'return' | 'ratio';
type Key = Pick<NamedFigure, 'account' | 'name' | 'subject'>;

export type Comparison = {
  compared: number;
  same: number;
  differences: (Key & { kind: Kind; other: number | null; ours: number | null })[];
  onlyOther: Key[];
  onlyOurs: Key[];
};

const limits = { shares: 1e-9, money: 0.01, return: 1e-6, ratio: 1e-6 };
/** A difference of exactly the limit is the same, and subtracting can make it look larger by less than this. */
const ARITHMETIC = 1e-9;

/** A figure at a time of the day with the market open. The others are those of an evening. */
export function isLive({ name }: Pick<Key, 'name'>) {
  return name.startsWith('live.');
}

function kindOf(name: string): Kind {
  if (name === 'shares') return 'shares';
  if (/^((price|value|cost|gain|cash)$|(change|gain|income|tax|live)\.)/.test(name)) return 'money';
  return /^(return|attribution)\./.test(name) ? 'return' : 'ratio';
}

function within(kind: Kind, other: number | null, ours: number | null) {
  if (other === null || ours === null) return other === ours;
  const part = kind === 'ratio' ? Math.max(1, Math.abs(other), Math.abs(ours)) : 1;
  return Math.abs(other - ours) <= limits[kind] * part + ARITHMETIC;
}

/** By account, name and subject. A figure without a subject comes first. */
export function order(a: Key, b: Key) {
  for (const field of ['account', 'name', 'subject'] as const) {
    const [first, second] = [a[field] ?? '', b[field] ?? ''];
    if (first !== second) return first < second ? -1 : 1;
  }
  return 0;
}

function byKey(list: readonly NamedFigure[]) {
  const figures = new Map(list.map((one) => [JSON.stringify([one.account, one.name, one.subject]), one]));
  if (!figures.size) throw new Error('A list has no figures');
  if (figures.size !== list.length) throw new Error('A list has the same figure twice');
  return figures;
}

/** The errors name no figure, since a log may keep them. */
export function compare(other: readonly NamedFigure[], ours: readonly NamedFigure[]): Comparison {
  const others = byKey(other);
  const own = byKey(ours);
  if (new Set([...other, ...ours].map((one) => one.portfolio)).size > 1) {
    throw new Error('The figures are of more than one portfolio');
  }
  const result: Comparison = { compared: 0, same: 0, differences: [], onlyOther: [], onlyOurs: [] };
  for (const [key, { account, name, subject, value }] of others) {
    const match = own.get(key);
    if (!match) {
      result.onlyOther.push({ account, name, subject });
      continue;
    }
    result.compared++;
    const kind = kindOf(name);
    if (within(kind, value, match.value)) result.same++;
    else result.differences.push({ account, name, subject, kind, other: value, ours: match.value });
  }
  for (const [key, { account, name, subject }] of own) {
    if (!others.has(key)) result.onlyOurs.push({ account, name, subject });
  }
  result.differences.sort(order);
  result.onlyOther.sort(order);
  result.onlyOurs.sort(order);
  return result;
}
