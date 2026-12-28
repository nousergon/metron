import type { ReactNode } from 'react';
import type { sample } from '../data/sample.ts';

type Data = typeof sample;
export type Props<K extends keyof Data> = Pick<Data, K>;

export type Feature<K extends keyof Data = keyof Data> = {
  name: string;
  title: string;
  uses: readonly K[];
  page: () => Promise<{ default: (props: Props<K>) => ReactNode }>;
};
