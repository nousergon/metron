import type { Feature, Props } from '../types.ts';

const uses = ['portfolio', 'market'] as const;
type Source = (typeof uses)[number];
export type AttributionProps = Props<Source>;

export default {
  name: 'attribution',
  title: 'Attribution',
  uses,
  page: () => import('./page.tsx'),
  named: () => import('./named.ts'),
} satisfies Feature<Source>;
