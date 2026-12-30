import type { Feature, Props } from '../types.ts';
import { groupKey, groups } from './groups/list.ts';

const uses = ['holdings', 'market', 'history', 'freshness'] as const;
type Source = (typeof uses)[number];
export type HoldingsProps = Props<Source>;

export default {
  name: 'holdings',
  title: 'Holdings',
  examples: groups.map((group) => `/holdings?${new URLSearchParams({ group: groupKey(group) })}`),
  uses,
  page: () => import('./page.tsx'),
} satisfies Feature<Source>;
