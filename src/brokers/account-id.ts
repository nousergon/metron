import { createHmac } from 'node:crypto';

/** Names a broker's account without its number. Only the holder of the key can link the two. */
export function accountId(key: string, source: string, number: string): string {
  return createHmac('sha256', key).update(`${source}:${number}`).digest('hex').slice(0, 16);
}

/** With a shorter key, somebody could find the number by trying all. */
export function isLongEnough(key: string) {
  return [...key].length >= 32;
}
