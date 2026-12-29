import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
// The Next.js server test helpers expect its Node runtime globals.
import 'next/dist/server/node-environment-baseline.js';
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server.js';
import nextConfig from '../next.config.ts';
import { config } from '../proxy.ts';

function setBasePath(t: TestContext, value?: string) {
  const previous = process.env.METRON_BASE_PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.METRON_BASE_PATH;
    else process.env.METRON_BASE_PATH = previous;
  });
  if (value === undefined) delete process.env.METRON_BASE_PATH;
  else process.env.METRON_BASE_PATH = value;
}

for (const basePath of ['/dash/next', undefined]) {
  test(`the proxy covers pages but not static files with ${basePath ?? 'no base path'}`, (t) => {
    setBasePath(t, basePath);
    const next = nextConfig();
    assert.equal(next.basePath, basePath ?? '');
    const matches = (url: string) => unstable_doesMiddlewareMatch({ config, nextConfig: next, url });
    assert.equal(matches(basePath ?? '/'), true);
    assert.equal(matches(`${basePath ?? ''}/about`), true);
    assert.equal(matches(`${basePath ?? ''}/_next/static/example.js`), false);
  });
}

test('an invalid base path stops configuration without echoing the value', (t) => {
  setBasePath(t);
  for (const invalid of ['', 'dash/next', '/dash/next/', '/']) {
    process.env.METRON_BASE_PATH = invalid;
    assert.throws(nextConfig, { message: /^METRON_BASE_PATH must start with \/ and must not end with \/\.$/ });
  }
});
