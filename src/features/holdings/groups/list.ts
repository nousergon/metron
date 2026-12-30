import type { Column } from '../figures.ts';
import accounting from './accounting.ts';
import leverage from './leverage.ts';
import position from './position.ts';
import returns from './returns.ts';
import today from './today.ts';
import trading from './trading.ts';
import valuation from './valuation.ts';

type Group = { name: string; atClose?: boolean; columns: readonly Column[] };
export const allGroups = 'all';
export const groups: [Group, ...Group[]] = [today, position, returns, trading, valuation, leverage, accounting];

export function groupKey({ name }: Group) {
  return name.toLowerCase();
}
