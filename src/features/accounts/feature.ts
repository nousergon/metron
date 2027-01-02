import type { Feature, Props } from '../types.ts';

const uses = ['holdings', 'market', 'history', 'freshness', 'portfolio'] as const;
type Source = (typeof uses)[number];
export type AccountsProps = Props<Source>;

export default {
  name: 'accounts',
  title: 'Accounts',
  uses,
  page: () => import('./page.tsx'),
  adds: () => import('./adds.ts'),
} satisfies Feature<Source>;
