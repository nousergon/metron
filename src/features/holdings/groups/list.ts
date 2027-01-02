import type { Column } from '../../../parts/figures.ts';
import position from '../../../parts/position.ts';
import today from '../../../parts/today.ts';
import accounting from './accounting.ts';
import leverage from './leverage.ts';
import returns from './returns.ts';
import trading from './trading.ts';
import valuation from './valuation.ts';

type Group = { name: string; atClose?: boolean; columns: readonly Column[] };
/** What is known of the stock itself, whatever is held of it. */
export const stockGroups: Group[] = [returns, trading, valuation, leverage, accounting];
export const groups: [Group, ...Group[]] = [today, position, ...stockGroups];
