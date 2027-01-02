import { type AccountRestriction, choose } from '../core/choice.ts';
import { type NamedFigure, order } from '../core/compare.ts';
import type { ValuesInput } from '../core/values.ts';
import type { sample } from '../data/sample.ts';

type Chosen = 'holdings' | 'portfolio' | 'history';
type Rest = Pick<typeof sample, 'reports'> & {
  freshness: { tradingDays: string[]; sharesAsOf: Record<string, string> };
  market: Omit<(typeof sample)['market'], 'rates'> & Pick<ValuesInput, 'rates'>;
};
type Feature = {
  accounts?: AccountRestriction;
  named?: () => Promise<{
    default: (
      data: Rest & Pick<ReturnType<typeof choose>, Chosen>,
      account: string | null,
    ) => Omit<NamedFigure, 'portfolio' | 'account'>[];
  }>;
};

/** Every feature's named figures of the last evening: of all accounts together, and of each one as if chosen alone. */
export async function figures(
  features: readonly Feature[],
  portfolio: string,
  data: Rest & { portfolio: Parameters<typeof choose>[0] },
): Promise<NamedFigure[]> {
  const day = data.portfolio.indexHistory.at(-1)?.day;
  // The evening of the last close, on the same day in New York. Without quotes, only closes are left.
  const evening = { ...data, market: { ...data.market, now: `${day}T23:00:00Z`, quotes: {}, indexQuote: null } };
  const result: NamedFigure[] = [];
  for (const { accounts, named } of features) {
    if (!named) continue;
    const { default: name } = await named();
    for (const account of [null, ...Object.keys(data.portfolio.accounts)]) {
      const choice = choose(data.portfolio, account === null ? [] : [account], accounts);
      // A page for taxable accounts has no figures of another one.
      if (account !== null && !choice.selected.length) continue;
      const { holdings, portfolio: chosen, history } = choice;
      for (const one of name({ ...evening, holdings, portfolio: chosen, history }, account)) {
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
