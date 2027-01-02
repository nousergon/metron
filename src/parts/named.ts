import type { Figure } from './table.tsx';

/** One figure of a page with the name that stays. */
export function named(name: string, subject: string | null, figure: Figure | undefined) {
  if (figure === undefined) return { name, subject, value: null, reason: 'Not calculated.' };
  return typeof figure === 'number' ? { name, subject, value: figure } : { name, subject, ...figure };
}
