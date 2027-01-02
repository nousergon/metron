import type { Feature, Props } from '../types.ts';

const uses = ['holdings', 'market', 'history', 'freshness', 'reports', 'portfolio'] as const;
type Source = (typeof uses)[number];
export type HoldingsProps = Props<Source>;

export default {
  name: 'holdings',
  title: 'Holdings',
  uses,
  page: () => import('./page.tsx'),
  named: () => import('./named.ts'),
  adds: () => import('./adds.ts'),
} satisfies Feature<Source>;
