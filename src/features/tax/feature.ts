import type { Feature, Props } from '../types.ts';

// In `history` a transaction can have the day on which it counts for returns; for tax its own day decides.
const uses = ['portfolio', 'market'] as const;
type Source = (typeof uses)[number];
export type TaxProps = Props<Source>;

export default {
  name: 'tax',
  title: 'Tax',
  accounts: 'taxable',
  uses,
  page: () => import('./page.tsx'),
  adds: () => import('./adds.ts'),
  named: () => import('./named.ts'),
} satisfies Feature<Source>;
