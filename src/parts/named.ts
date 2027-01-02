import type { Figure } from './table.tsx';

/** A figure of a page under a name that stays. */
export function line(name: string, subject: string | null, figure: Figure | undefined) {
  if (figure === undefined) return { name, subject, value: null, reason: 'Not calculated.' };
  if (typeof figure === 'number') return { name, subject, value: figure };
  return { name, subject, value: figure.value, reason: figure.reason };
}
