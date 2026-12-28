import { setTimeout as sleep } from 'node:timers/promises';
import { readXml } from './flex.ts';

const service = 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/';
const retryable = new Set(['1001', '1004', '1005', '1006', '1007', '1008', '1009', '1018', '1019', '1021']);
const delays = [2000, 6000, 15000, 30000];

export class ExpiredTokenError extends Error {
  constructor() {
    super('Flex token expired');
    this.name = 'ExpiredTokenError';
  }
}

async function get(url: URL) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error('Flex HTTP error');
  return response.text();
}

export function flexClient(send = get, now = Date.now, wait: (ms: number) => Promise<void> = sleep) {
  const starts: number[] = [];

  async function request(url: URL) {
    for (;;) {
      const last = starts.at(-1);
      const first = starts[0];
      const next = Math.max(
        last === undefined ? 0 : last + 1000,
        starts.length === 10 && first !== undefined ? first + 60000 : 0,
      );
      const time = now();
      if (time >= next) {
        starts.push(time);
        if (starts.length > 10) starts.shift();
        break;
      }
      await wait(next - time);
    }
    try {
      return await send(url);
    } catch {
      // A transport error may contain the full URL.
    }
    throw new Error('Flex request failed');
  }

  async function step(action: 'SendRequest' | 'GetStatement', token: string, query: string) {
    const url = new URL(action, service);
    url.search = new URLSearchParams({ t: token, q: query, v: '3' }).toString();
    for (let attempt = 0; ; attempt++) {
      const xml = await request(url);
      const root = readXml(xml);
      const field = (name: string) => root.children.find((item) => item.name === name)?.text;
      const status = field('Status');
      if (action === 'GetStatement' && root.name === 'FlexQueryResponse' && status !== 'Fail') return xml;
      const reference = field('ReferenceCode');
      if (action === 'SendRequest' && status === 'Success' && reference) return reference;
      const code = field('ErrorCode');
      if (status !== 'Fail' || !code) throw new Error('Invalid Flex response');
      if (code === '1012') throw new ExpiredTokenError();
      const delay = delays[attempt];
      if (!retryable.has(code) || delay === undefined) throw new Error('Flex request rejected');
      await wait(delay);
    }
  }

  return async function fetchReport(token: string, query: string) {
    const reference = await step('SendRequest', token, query);
    return step('GetStatement', token, reference);
  };
}

/** Share the request limits across reports. */
export const fetchReport = flexClient();
