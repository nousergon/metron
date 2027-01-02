import type { Feature, Props } from '../types.ts';

const uses = ['holdings', 'market', 'history', 'freshness'] as const;
type Source = (typeof uses)[number];
export type RiskProps = Props<Source>;

export default {
  name: 'risk',
  title: 'Risk',
  uses,
  page: () => import('./page.tsx'),
  named: () => import('./named.ts'),
} satisfies Feature<Source>;
