import { createHmac } from 'node:crypto';

/** Names an Interactive Brokers account without its number. Only the holder of the key can link the two. */
export function accountId(key: string, number: string): string {
  return createHmac('sha256', key).update(`flex:${number}`).digest('hex').slice(0, 16);
}
