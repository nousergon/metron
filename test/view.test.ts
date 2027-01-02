import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NextRequest } from 'next/server.js';
import { proxy } from '../proxy.ts';

async function kept(address: string) {
  const response = await proxy(new NextRequest(`http://127.0.0.1${address}`));
  return response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]);
}

test('the browser is not told to keep a choice, or keeps a word that no link has or that of another page', async () => {
  assert.deepEqual(await kept('/?rows=kind&group=trading'), ['rows=kind']);
  assert.deepEqual(await kept('/holdings?prices=close&rows=sector'), ['rows=sector', 'prices=close']);
  for (const address of [
    '/?rows=kind&rows=sector',
    '/?rows=',
    '/?rows=zq%0A1',
    `/?rows=${'z'.repeat(21)}`,
    '/tax?rows=kind',
  ])
    assert.deepEqual(await kept(address), [], address);
});
