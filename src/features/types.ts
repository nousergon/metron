import type { ReactNode } from 'react';
import type { sample } from '../data/sample.ts';
import type { Query } from '../parts/table-address.ts';

type Data = typeof sample;
export type Props<K extends keyof Data> = Pick<Data, K> & { query: Query };

// Not React's ComponentClass: a class that names fewer props would not fit a list of all features.
type Page<P> = ((props: P) => ReactNode) | (new (props: P) => { render(): ReactNode });

export type Feature<K extends keyof Data = keyof Data> = {
  name: string;
  title: string;
  menu?: boolean;
  // Additional phone checks, e.g. /holdings?group=today, without the deployment prefix.
  // Provide at least one when menu is false.
  examples?: readonly string[];
  uses: readonly K[];
  page: () => Promise<{ default: Page<Props<K>> }>;
};
