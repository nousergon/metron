import type { Feature, Props } from '../types.ts';

const uses = ['portfolio', 'market'] as const;
type Source = (typeof uses)[number];
export type TransactionsProps = Props<Source>;

export default {
  name: 'transactions',
  title: 'Transactions',
  uses,
  page: () => import('./page.tsx'),
} satisfies Feature<Source>;
