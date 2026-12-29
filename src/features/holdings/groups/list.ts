import type { Column } from '../calculate.ts';
import position from './position.ts';
import today from './today.ts';

type Group = { name: string; columns: Column[] };
export const groups: [Group, ...Group[]] = [today, position];
