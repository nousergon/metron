import { type ComponentType, createElement } from 'react';
import type { sample } from '../data/sample.ts';
import type { Feature, Props, Query } from './types.ts';

export const features: Feature[] = [
  // Menu order. The first feature also answers at /.
  (await import('./about/feature.ts')).default,
];

export function menu(list: readonly Feature[]) {
  return list.map(({ name, title }) => ({ href: `/${name}`, title }));
}

export function findFeature(list: readonly Feature[], name?: string) {
  return name === undefined ? list[0] : list.find((one) => one.name === name);
}

export async function show<K extends keyof typeof sample>(feature: Feature<K>, data: typeof sample, query?: Query) {
  const { default: page } = await feature.page();
  const props: Record<string, unknown> = Object.fromEntries(feature.uses.map((key) => [key, data[key]]));
  if (query !== undefined) props.query = query;
  // Rendered by React, not called: the page may be a client component.
  return createElement(page as ComponentType<Props<K>>, props as Props<K>);
}
