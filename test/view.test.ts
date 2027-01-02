import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NextRequest } from 'next/server.js';
import { proxy } from '../proxy.ts';

async function open(address: string) {
  const { headers } = await proxy(new NextRequest(`http://127.0.0.1${address}`));
  const location = headers.get('location');
  return [headers.getSetCookie().map((cookie) => cookie.split(';')[0]), location && new URL(location).search];
}

test('a refresh, a reload or a sort in an old tab takes the place of a newer choice, or a click is not kept', async () => {
  assert.deepEqual(await open('/?rows=kind&group=trading&keep=rows'), [['rows=kind'], '?rows=kind&group=trading']);
  assert.deepEqual(await open('/holdings?prices=close&rows=sector&keep=prices'), [
    ['prices=close'],
    '?prices=close&rows=sector',
  ]);
  assert.deepEqual(await open('/?rows=kind&prices=close&sort=value'), [[], null]);
});

test('the browser keeps a word that no link has, or that of another page', async () => {
  for (const address of [
    '/?rows=kind&rows=sector&keep=rows',
    '/?rows=&keep=rows',
    '/?keep=rows',
    '/?rows=zq%0A1&keep=rows',
    `/?rows=${'z'.repeat(21)}&keep=rows`,
    '/?group=trading&keep=group',
    '/tax?rows=kind&keep=rows',
  ])
    assert.deepEqual(await open(address), [[], null], address);
});
