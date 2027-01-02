import type { ReactNode } from 'react';
import type { Sum } from '../core/adds.ts';
import type { AccountRestriction, choose } from '../core/choice.ts';
import type { NamedFigure } from '../core/compare.ts';
import type { ValuesInput } from '../core/values.ts';
import type { sample } from '../data/sample.ts';
import type { Query } from '../parts/table-address.ts';

type Choice = ReturnType<typeof choose>;
type Optional<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
/** The sample's form, with what a stored portfolio may not know. */
export type Data = Omit<typeof sample, 'holdings' | 'portfolio' | 'history' | 'market' | 'freshness'> & {
  holdings: Choice['holdings'];
  market: Omit<(typeof sample)['market'], 'rates'> & Pick<ValuesInput, 'rates'>;
  history: Optional<Choice['history'], 'recorded'>;
  portfolio: Parameters<typeof choose>[0] & Partial<Pick<Choice['portfolio'], 'observations' | 'deferredWithdrawals'>>;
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
  /** The totals that the page shows with their parts, each under a name without an account or a symbol. */
  adds?: () => Promise<{ default: (data: Pick<Data, K>) => Sum[] }>;
  /** Names for the figures of one account, or of all together when `account` is null. */
  named?: () => Promise<{
    default: (data: Pick<Data, K>, account: string | null) => Omit<NamedFigure, 'portfolio' | 'account'>[];
  }>;
};
