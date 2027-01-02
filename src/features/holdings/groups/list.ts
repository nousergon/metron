import accounting from '../../../parts/accounting.ts';
import type { Column } from '../../../parts/figures.ts';
import leverage from '../../../parts/leverage.ts';
import position from '../../../parts/position.ts';
import today from '../../../parts/today.ts';
import trading from '../../../parts/trading.ts';
import valuation from '../../../parts/valuation.ts';
import returns from './returns.ts';

type Group = { name: string; atClose?: boolean; columns: readonly Column[] };
/** What is known of the stock itself, whatever is held of it. */
export const stockGroups: Group[] = [returns, trading, valuation, leverage, accounting];
export const groups: [Group, ...Group[]] = [today, position, ...stockGroups];
