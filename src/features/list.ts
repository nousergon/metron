import { type ComponentType, createElement } from 'react';
import type { Data, Feature, Props } from './types.ts';

export const features: Feature[] = [
  // Menu order. The first feature also answers at /.
  (await import('./holdings/feature.ts')).default,
  (await import('./performance/feature.ts')).default,
  (await import('./tax/feature.ts')).default,
  (await import('./transactions/feature.ts')).default,
  (await import('./risk/feature.ts')).default,
  (await import('./attribution/feature.ts')).default,
  (await import('./accounts/feature.ts')).default,
  (await import('./about/feature.ts')).default,
  (await import('./holding/feature.ts')).default,
];

export function menu(list: readonly Feature[]) {
  return list.filter((one) => one.menu !== false).map(({ name, title }) => ({ href: `/${name}`, title }));
}

export function findFeature(list: readonly Feature[], name?: string) {
  return name === undefined ? list[0] : list.find((one) => one.name === name);
}

export async function show<K extends keyof Data>(feature: Feature<K>, data: Data, query: Props<K>['query']) {
  const { default: page } = await feature.page();
  const props = Object.fromEntries(feature.uses.map((key) => [key, data[key]])) as Pick<Data, K>;
  // Rendered by React, not called: the page may be a client component.
  return createElement(page as ComponentType<Props<K>>, { ...props, query });
}
