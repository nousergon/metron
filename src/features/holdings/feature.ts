import type { Feature, Props } from '../types.ts';
import { allGroups, groupKey, groups } from './groups/list.ts';

const name = 'holdings';
const uses = ['holdings', 'market', 'history', 'freshness', 'reports'] as const;
type Source = (typeof uses)[number];
export type HoldingsProps = Props<Source>;

export default {
  name,
  title: 'Holdings',
  uses,
  examples: [...groups.map(groupKey), allGroups].map((group) => `/${name}?${new URLSearchParams({ group })}`),
  page: () => import('./page.tsx'),
} satisfies Feature<Source>;
