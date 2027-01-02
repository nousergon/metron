import { type AccountRestriction, choose } from '../core/choice.ts';
import { type NamedFigure, order } from '../core/compare.ts';
import type { ValuesInput } from '../core/values.ts';
import type { sample } from '../data/sample.ts';

type Chosen = 'holdings' | 'portfolio' | 'history';
type Rest = Pick<typeof sample, 'reports'> & {
  freshness: { tradingDays: string[]; sharesAsOf: Record<string, string> };
  market: Omit<(typeof sample)['market'], 'rates'> & Pick<ValuesInput, 'rates'>;
};
export type Choosable = Rest & { portfolio: Parameters<typeof choose>[0] };
export type ChosenData = Rest & Pick<ReturnType<typeof choose>, Chosen>;
type Feature = {
  accounts?: AccountRestriction;
  named?: () => Promise<{
    default: (data: ChosenData, account: string | null) => Omit<NamedFigure, 'portfolio' | 'account'>[];
  }>;
};

const live = ['price', 'value', 'change.day'];

/** Those that change while the market is open, under names of their own beside the evening's. */
export function liveFigures(all: readonly NamedFigure[]): NamedFigure[] {
  return all.flatMap((one) => (live.includes(one.name) ? [{ ...one, name: `live.${one.name}` }] : []));
}

/** What a page takes: with all accounts, then with each one as if chosen alone. */
export function* perChoice(data: Choosable, restriction?: AccountRestriction) {
  for (const account of [null, ...Object.keys(data.portfolio.accounts)]) {
    const choice = choose(data.portfolio, account === null ? [] : [account], restriction);
    // A page for taxable accounts has no figures of another one.
    if (account !== null && !choice.selected.length) continue;
    const { holdings, portfolio, history } = choice;
    yield { account, chosen: { ...data, holdings, portfolio, history } };
  }
}

/** Every feature's named figures: of all accounts together, and of each one as if chosen alone. */
export async function figures(
  features: readonly Feature[],
  portfolio: string,
  data: Choosable,
): Promise<NamedFigure[]> {
  const result: NamedFigure[] = [];
  for (const { accounts, named } of features) {
    if (!named) continue;
    const { default: name } = await named();
    for (const { account, chosen } of perChoice(data, accounts)) {
      for (const one of name(chosen, account)) {
        result.push({ portfolio, account: account ?? 'all', ...one });
      }
    }
  }
  result.sort(order);
  // Its text names no figure, since a log may keep it.
  if (result.some((one, i) => i > 0 && order(result[i - 1] as NamedFigure, one) === 0)) {
    throw new Error('Two figures have the same name');
  }
  return result;
}
