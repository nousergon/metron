import type { Feature, Props } from '../types.ts';

const uses = ['history', 'holdings', 'market', 'freshness', 'portfolio'] as const;
type Source = (typeof uses)[number];
export type PerformanceProps = Props<Source>;

export default {
  name: 'performance',
  title: 'Performance',
  uses,
  page: () => import('./page.tsx'),
  adds: () => import('./adds.ts'),
  named: () => import('./named.ts'),
} satisfies Feature<Source>;
