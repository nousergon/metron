import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function webServer(): string {
  const candidates = [
    join(here, 'web', 'server.js'),
    join(here, '..', '.next', 'standalone', 'server.js'),
    join(here, '..', '..', '.next', 'standalone', 'server.js'),
  ];
  const found = candidates.find((one) => existsSync(one));
  if (!found) throw new Error('web part not found');
  return found;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('no free port'));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function ended(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child: ChildProcess, ms: number): Promise<void> {
  if (ended(child)) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function stop(child: ChildProcess): Promise<void> {
  if (ended(child)) return;
  child.kill('SIGTERM');
  await waitForExit(child, 5000);
  if (!ended(child)) {
    child.kill('SIGKILL');
    await waitForExit(child, 1000);
  }
}

async function waitForPage(port: number, child: ChildProcess, ms = 30000): Promise<Response> {
  const until = Date.now() + ms;
  let last: unknown;
  while (Date.now() < until) {
    if (ended(child)) throw new Error('web part ended before it answered');
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      if (response.ok) return response;
      await response.body?.cancel();
      last = new Error(`web part answered ${response.status}`);
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw last instanceof Error ? last : new Error('web part did not answer');
}

async function check(): Promise<void> {
  const server = webServer();
  const port = await freePort();
  const child = spawn(process.execPath, [server], {
    cwd: dirname(server),
    env: {
      ...process.env,
      HOSTNAME: '127.0.0.1',
      PORT: String(port),
      NODE_ENV: 'production',
      METRON_SAMPLE: '1',
    },
    stdio: 'ignore',
  });
  try {
    const response = await waitForPage(port, child);
    await response.text();
  } finally {
    await stop(child);
  }
}

async function main(): Promise<void> {
  const [command] = process.argv.slice(2);
  if (command === 'check') {
    await check();
    return;
  }
  console.error('usage: metron check');
  process.exitCode = 2;
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'check failed');
  process.exitCode = 1;
}
