import type { ReactNode } from 'react';
import type { sample } from '../data/sample.ts';

type Data = typeof sample;
export type Query = Readonly<Record<string, string | readonly string[] | undefined>>;
export type Props<K extends keyof Data> = Pick<Data, K> & { query?: Query };

// Not React's ComponentClass: a class that names fewer props would not fit a list of all features.
type Page<P> = ((props: P) => ReactNode) | (new (props: P) => { render(): ReactNode });

export type Feature<K extends keyof Data = keyof Data> = {
  name: string;
  title: string;
  uses: readonly K[];
  page: () => Promise<{ default: Page<Props<K>> }>;
};
