import type { Feature, Props } from '../types.ts';

const uses = ['holdings', 'market', 'history', 'freshness', 'portfolio', 'reports'] as const;
type Source = (typeof uses)[number];
export type HoldingProps = Props<Source>;

export default {
  name: 'holding',
  title: 'Holding',
  menu: false,
  uses,
  page: () => import('./page.tsx'),
} satisfies Feature<Source>;
