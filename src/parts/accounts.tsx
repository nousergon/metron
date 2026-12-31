import type { choose } from '../core/choice.ts';
import { type Query, queryParams } from './table-address.ts';

export function readAccounts(value: Query['accounts']): string[] {
  return (typeof value === 'string' ? [value] : (value ?? [])).flatMap((list) => list.split(','));
}

export function accountQuery(selected: readonly string[]): Query {
  return selected.length ? { accounts: selected.join(',') } : {};
}

export function Accounts({ choice, query }: { choice: ReturnType<typeof choose>; query: Query }) {
  const { available, selected, excluded, laterStart } = choice;
  function link(name?: string) {
    const active = name ? selected.includes(name) : !selected.length;
    const next = name ? selected.filter((one) => one !== name) : [];
    if (name && !active) next.push(name);
    const params = queryParams({ ...query, ...accountQuery(next) });
    return (
      <a key={name} href={`?${params}`} aria-current={active ? 'true' : undefined}>
        {name ?? 'All accounts'}
      </a>
    );
  }
  return (
    <>
      <nav aria-label="Accounts" className="choices accounts">
        {link()}
        {available.map(link)}
      </nav>
      {excluded > 0 && <p>Taxable accounts only. Accounts left out: {excluded}.</p>}
      {laterStart && <p>Combined history starts on {laterStart}, the first evening shared by all selected accounts.</p>}
    </>
  );
}
