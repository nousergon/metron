import type { Column } from '../figures.ts';
import position from './position.ts';
import today from './today.ts';

type Group = { name: string; columns: readonly Column[] };
export const groups: [Group, ...Group[]] = [today, position];

export function groupKey({ name }: Group) {
  return name.toLowerCase();
}
