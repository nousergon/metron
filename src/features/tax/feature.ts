import type { Feature, Props } from '../types.ts';

const uses = ['history', 'holdings', 'market'] as const;
type Source = (typeof uses)[number];
export type TaxProps = Props<Source>;

export default {
  name: 'tax',
  title: 'Tax',
  accounts: 'taxable',
  uses,
  page: () => import('./page.tsx'),
} satisfies Feature<Source>;
