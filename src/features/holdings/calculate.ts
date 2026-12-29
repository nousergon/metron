import { type Holding, type ValuesInput, values } from '../../core/values.ts';
import type { Figure } from '../../parts/table.tsx';

type Input = {
  holdings: readonly (Holding & { account: string })[];
  market: Pick<ValuesInput, 'closes' | 'rates'>;
  history: { accounts: Record<string, readonly { cash: number | null }[]> };
};

export type Row = {
  name: string;
  value: Figure;
  gain?: Figure;
  share?: Figure;
};

type Detail = Row & { cost?: number };

const zeroCost = 'Cost is zero.';

function figure(value: number | null | undefined, unavailable: string, partial?: string): Figure {
  if (value == null || !Number.isFinite(value)) {
    return { value: null, reason: partial ? `${unavailable} ${partial}` : unavailable };
  }
  return partial ? { value, reason: partial } : value;
}

function sum(rows: readonly Detail[], metric: 'value' | 'gain') {
  let amount: number | null = null;
  const missing: string[] = [];
  for (const row of rows) {
    const value = row[metric];
    if (typeof value === 'number') amount = (amount ?? 0) + value;
    else if (value !== undefined) missing.push(row.name);
  }
  return { amount, partial: missing.length ? `Omitted: ${missing.join(', ')}.` : undefined };
}

function heading(name: string, rows: readonly Detail[]): Row {
  const value = sum(rows, 'value');
  const gain = sum(rows, 'gain');
  const cost = rows.reduce((total, row) => total + (row.cost ?? 0), 0);
  const share = gain.amount !== null && Number.isFinite(cost) && cost !== 0 ? gain.amount / cost : null;
  const shareReason = Number.isFinite(gain.amount) && cost === 0 ? zeroCost : 'Gain or its cost basis unavailable.';
  return {
    name,
    value: figure(value.amount, 'No usable value sum.', value.partial),
    gain: figure(gain.amount, 'No usable gain sum.', gain.partial),
    share: figure(share, shareReason, gain.partial),
  };
}

export function calculate({ holdings, market, history }: Input) {
  if (holdings.length === 0) return { sections: [], total: null };

  const groups = new Map<string, (typeof holdings)[number][]>();
  for (const account of Object.keys(history.accounts)) groups.set(account, []);
  for (const [account, held] of Map.groupBy(holdings, (one) => one.account)) groups.set(account, held);

  const sections = [...groups].map(([account, held]) => {
    const rows: Detail[] = values({ ...market, holdings: held }).holdings.map((one) => {
      const priceReason = Number.isFinite(one.price) ? 'Exchange rate unavailable.' : 'Price unavailable.';
      const gainReason = Number.isFinite(one.value) ? 'Cost unavailable.' : priceReason;
      const gain = figure(one.gain, gainReason);
      return {
        name: one.symbol,
        value: figure(one.value, priceReason),
        gain,
        share: figure(one.gainShare, one.cost === 0 ? zeroCost : gainReason),
        ...(typeof gain === 'number' && one.cost !== null ? { cost: one.cost } : {}),
      };
    });
    const evenings = Object.hasOwn(history.accounts, account) ? history.accounts[account] : undefined;
    rows.push({ name: 'Cash', value: figure(evenings?.at(-1)?.cash, 'Cash unavailable for the last evening.') });
    return { heading: heading(account, rows), rows };
  });
  const total = heading(
    'Total',
    sections.flatMap(({ heading, rows }) => rows.map((row) => ({ ...row, name: `${heading.name}: ${row.name}` }))),
  );
  return { sections, total };
}
