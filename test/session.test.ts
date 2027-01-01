import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type TestContext, test } from 'node:test';
import { visitor } from '../src/web/session.ts';

const owner = 'ZQOWNER';
const cookie = 'zq-session=ZQCOOKIE';

async function service(t: TestContext, listener: RequestListener) {
  const server = createServer(listener).listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('a stranger or a visitor without a session is not taken for the owner', async (t) => {
  const asked: unknown[] = [];
  let answer = '';
  const authUrl = await service(t, (request, response) => {
    asked.push([request.method, request.url, request.headers.cookie]);
    response.end(answer);
  });
  const ask = (text: string) => {
    answer = text;
    return visitor(cookie, { authUrl, owner });
  };
  assert.equal(await ask('{"session":{},"user":{"id":"ZQOWNER"}}'), 'owner');
  assert.equal(await ask('{"user":{"id":"ZQOTHER"}}'), 'other');
  assert.equal(await ask('null'), 'nobody');
  assert.deepEqual(asked, Array(3).fill(['GET', '/api/auth/get-session', cookie]));
  for (const none of [undefined, null, '']) assert.equal(await visitor(none, { authUrl, owner }), 'nobody');
  assert.equal(asked.length, 3, 'nothing is asked without a cookie');
});

test('a sign-in service in trouble does not look like nobody, and a redirect gets no cookie', async (t) => {
  let redirected = 0;
  const elsewhere = await service(t, (_, response) => {
    redirected++;
    response.end('{"user":{"id":"ZQOWNER"}}');
  });
  const troubles: Record<string, RequestListener> = {
    error: (_, response) => response.writeHead(500).end('null'),
    redirect: (_, response) => response.writeHead(302, { location: elsewhere }).end('null'),
    'no content': (_, response) => response.writeHead(204).end(),
    'another form': (_, response) => response.end('<html></html>'),
    'no user': (_, response) => response.end('{"session":{}}'),
    'an id that is no text': (_, response) => response.end('{"user":{"id":7}}'),
    'an empty id': (_, response) => response.end('{"user":{"id":""}}'),
    'a closed connection': (request) => request.socket.destroy(),
    'an answer that never ends': (_, response) => void response.write('null'),
  };
  await Promise.all(
    Object.entries(troubles).map(async ([name, listener]) => {
      const authUrl = await service(t, listener);
      assert.equal(await visitor(cookie, { authUrl, owner }), 'unavailable', name);
    }),
  );
  assert.equal(redirected, 0);
  assert.equal(await visitor('zq=\nZQ', { authUrl: elsewhere, owner }), 'unavailable', 'a cookie that cannot be sent');
});
