import { adds, type Sum } from '../core/adds.ts';
import { type Choosable, type ChosenData, perChoice } from './figures.ts';

type Feature = {
  name: string;
  accounts?: 'taxable';
  adds?: () => Promise<{ default: (data: ChosenData) => Sum[] }>;
};

/** Judges the totals that the features state, for all accounts together and for each one as if chosen alone. */
export async function addsUp(features: readonly Feature[], data: Choosable) {
  const counts = { right: 0, wrong: 0, unknown: 0 };
  const names: Record<string, number> = {};
  for (const { name, accounts, adds: load } of features) {
    if (!load) continue;
    const { default: sums } = await load();
    for (const { chosen } of perChoice(data, accounts)) {
      for (const one of sums(chosen)) {
        const result = adds(one);
        counts[result]++;
        const named = `${name}.${one.name}`;
        if (result === 'wrong') names[named] = (names[named] ?? 0) + 1;
      }
    }
  }
  if (!Object.values(counts).some(Boolean)) throw new Error('No page states a sum');
  return { ...counts, names };
}
