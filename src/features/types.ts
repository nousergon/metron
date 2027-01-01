import type { ReactNode } from 'react';
import type { AccountRestriction, choose } from '../core/choice.ts';
import type { sample } from '../data/sample.ts';
import type { Query } from '../parts/table-address.ts';

type Choice = ReturnType<typeof choose>;
type Portfolio = Choice['portfolio'];
export type Data = Omit<typeof sample, 'portfolio' | 'history' | 'freshness'> & {
  history: Choice['history'];
  portfolio: Omit<Portfolio, 'observations'> & Partial<Pick<Portfolio, 'observations'>>;
  freshness: { tradingDays: string[]; sharesAsOf: Record<string, string> };
};
export type Props<K extends keyof Data> = Pick<Data, K> & { query: Query };

// Not React's ComponentClass: a class that names fewer props would not fit a list of all features.
type Page<P> = ((props: P) => ReactNode) | (new (props: P) => { render(): ReactNode });

export type Feature<K extends keyof Data = keyof Data> = {
  name: string;
  title: string;
  menu?: boolean;
  accounts?: AccountRestriction;
  uses: readonly K[];
  page: () => Promise<{ default: Page<Props<K>> }>;
};
