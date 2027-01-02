import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type TestContext, test } from 'node:test';
// The Next.js server test helpers expect its Node runtime globals.
import 'next/dist/server/node-environment-baseline.js';
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server.js';
import { NextRequest } from 'next/server.js';
import { config, proxy } from '../proxy.ts';

const signIn = 'https://zq.example/sign-in';
const names = ['METRON_DATABASE_URL', 'METRON_AUTH_URL', 'METRON_OWNER_ID', 'METRON_SIGN_IN_URL'];

/** A stored portfolio, and a sign-in service that gives one answer. */
async function door(t: TestContext, answer: string) {
  const server = createServer((_, response) => response.end(answer)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const before = names.map((name) => [name, process.env[name]] as const);
  t.after(() => {
    server.close();
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.METRON_DATABASE_URL = 'postgres://127.0.0.1/zq';
  process.env.METRON_AUTH_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.METRON_OWNER_ID = 'ZQOWNER';
  process.env.METRON_SIGN_IN_URL = signIn;
}

async function open(path = '/holdings', headers: Record<string, string> = { cookie: 'zq=1' }) {
  const response = await proxy(new NextRequest(`http://127.0.0.1${path}`, { headers }));
  return {
    passed: response.headers.get('x-middleware-next') === '1',
    status: response.status,
    text: await response.text(),
    location: response.headers.get('location'),
    cache: response.headers.get('cache-control'),
    ...(response.headers.has('set-cookie') && { cookie: true }),
  };
}

const cache = 'private, no-store';
const closed = { passed: false, status: 503, text: 'Sign-in is not available.', location: null, cache };

test('the owner is kept out', async (t) => {
  await door(t, '{"user":{"id":"ZQOWNER"}}');
  assert.equal((await open()).passed, true);
});

test('another person who is signed in sees the portfolio, or an address that does not exist', async (t) => {
  await door(t, '{"user":{"id":"ZQOTHER"}}');
  const refusal = { passed: false, status: 403, text: 'This page is not for you.', location: null, cache };
  for (const path of ['/', '/holdings?accounts=ZQ1&rows=kind&keep=rows', '/nothing/here', '/_next/data/zq.json']) {
    assert.deepEqual(await open(path), refusal);
    assert.equal(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url: path }), true, path);
  }
});

test('nobody is let in or not shown where to sign in', async (t) => {
  await door(t, 'null');
  const redirect = { passed: false, status: 303, text: '', location: signIn, cache };
  assert.deepEqual(await open(), redirect);
  assert.deepEqual(await open('/', {}), redirect);
});

test('a sign-in service in trouble opens the door', async (t) => {
  await door(t, '<html></html>');
  assert.deepEqual(await open(), closed);
});

test('a missing setting opens the door for a stored portfolio', async (t) => {
  await door(t, '{"user":{"id":"ZQOWNER"}}');
  for (const name of names) {
    const before = process.env[name];
    process.env[name] = '';
    // An empty address of the database is still one: only without the setting is there nothing to protect.
    if (name === 'METRON_DATABASE_URL') assert.equal((await open('/', {})).status, 303);
    else {
      assert.deepEqual(await open(), closed, name);
      delete process.env[name];
      assert.deepEqual(await open(), closed, name);
    }
    process.env[name] = before;
  }
});

test('the sample is behind the door too', async (t) => {
  await door(t, 'null');
  for (const name of names) delete process.env[name];
  assert.equal((await open()).passed, true);
});
