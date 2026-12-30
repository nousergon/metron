import type { Column } from '../figures.ts';
import position from './position.ts';
import returns from './returns.ts';
import today from './today.ts';
import trading from './trading.ts';

type Group = { name: string; atClose?: boolean; columns: readonly Column[] };
export const groups: [Group, ...Group[]] = [today, position, returns, trading];

export function groupKey({ name }: Group) {
  return name.toLowerCase();
}
