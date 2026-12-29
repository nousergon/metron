import { byHolding, type Holding } from './calculate.ts';

export type OneDayInput = {
  total: number;
  holdings: readonly Holding[];
  members: readonly { symbol: string; weight: number; return: number | null }[];
  accountReturn: number;
  indexReturn: number;
};

function held(ours: number, index: number) {
  if (ours === 0) return 'not held';
  if (ours === index) return 'same';
  return ours > index ? 'more' : 'less';
}

export function oneDay({ total, holdings, members, accountReturn, indexReturn }: OneDayInput) {
  if (total <= 0) throw new Error('Account total must be positive');
  if (!members.length) throw new Error('Missing index members');

  const values = new Map<string, number>();
  const returns: Record<string, number | null | undefined> = Object.create(null);
  for (const holding of holdings) {
    const { symbol, value } = holding;
    values.set(symbol, (values.get(symbol) ?? 0) + value);
    if (Number.isFinite(holding.return)) returns[symbol] = holding.return;
  }
  const ourWeights: Record<string, number> = Object.create(null);
  for (const [symbol, value] of values) ourWeights[symbol] = value / total;

  const indexWeights: Record<string, number> = Object.create(null);
  for (const member of members) {
    if (Object.hasOwn(indexWeights, member.symbol)) throw new Error('Duplicate index member');
    indexWeights[member.symbol] = member.weight;
    returns[member.symbol] = member.return;
  }

  const result = byHolding({ ourWeights, indexWeights, returns });
  const difference = accountReturn - indexReturn;
  const rest = difference - result.sum;
  const addsUp = Math.abs(rest) <= 0.0005;
  const names = result.names.slice(0, addsUp ? 15 : 0).map(({ symbol, difference }) => {
    const ourWeight = ourWeights[symbol] ?? 0;
    const indexWeight = indexWeights[symbol] ?? 0;
    return { symbol, ourWeight, indexWeight, return: returns[symbol], difference, held: held(ourWeight, indexWeight) };
  });
  return { difference, rest, addsUp, withoutReturn: result.withoutReturn, names };
}
