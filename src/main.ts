import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
// @ts-expect-error Next ships this HTML parser without TypeScript declarations.
import html from 'next/dist/compiled/node-html-parser';

async function freePort(host: string): Promise<number> {
  const socket = createServer().listen(0, host);
  await once(socket, 'listening');
  const address = socket.address();
  socket.close();
  await once(socket, 'close');
  if (!address || typeof address === 'string') throw new Error();
  return address.port;
}

async function waitForPage(url: URL, signal: AbortSignal): Promise<Response> {
  while (!signal.aborted) {
    try {
      // Ask Next for complete HTML rather than a Suspense shell that needs browser scripts.
      return await fetch(url, { signal, redirect: 'manual', headers: { 'user-agent': 'Googlebot' } });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error();
}

async function check() {
  const web = new URL('./web/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('.next/required-server-files.json', web), 'utf8'));
  const { basePath: prefix, trailingSlash } = manifest.config;
  if (typeof prefix !== 'string' || typeof trailingSlash !== 'boolean') throw new Error();
  const host = '127.0.0.1';
  const port = await freePort(host);
  const origin = `http://${host}:${port}`;
  const child = spawn(process.execPath, [fileURLToPath(new URL('server.js', web))], {
    cwd: web,
    env: { ...process.env, HOSTNAME: host, PORT: String(port) },
    stdio: 'ignore',
  });
  const ended = new AbortController();
  const exited = new Promise<void>((resolve) => {
    child.once('close', () => {
      ended.abort();
      resolve();
    });
    child.once('error', () => ended.abort());
  });
  const signal = AbortSignal.any([ended.signal, AbortSignal.timeout(30_000)]);
  try {
    const url = new URL(prefix && !trailingSlash ? prefix : `${prefix}/`, origin);
    if (url.origin !== origin) throw new Error();
    const page = await waitForPage(url, signal);
    if (!page.ok || !page.headers.get('content-type')?.includes('text/html')) throw new Error();
    const document = html.parse(await page.text());
    const main = document.querySelector('main');
    if (!main?.text.trim() || main.querySelector('[data-feature-error]')) throw new Error();
    const links: string[] = document
      .querySelectorAll('nav a')
      .map((link: { getAttribute(name: string): string }) => link.getAttribute('href'));
    if (!links.length || links.some((href) => !href?.startsWith(`${prefix}/`))) throw new Error();
    const script: string = document.querySelector('script[src]')?.getAttribute('src');
    if (!script?.startsWith(`${prefix}/_next/static/`)) throw new Error();
    const asset = await fetch(new URL(script, origin), { signal, redirect: 'error' });
    if (
      !asset.ok ||
      !asset.headers.get('content-type')?.includes('javascript') ||
      !(await asset.arrayBuffer()).byteLength
    ) {
      throw new Error();
    }
  } finally {
    child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), 2_000);
    await exited;
    clearTimeout(force);
  }
}

if (process.argv[2] === 'check') {
  try {
    await check();
  } catch (error) {
    console.error(`Metron check failed: ${error instanceof Error ? error.name : 'Error'} (src/main.ts)`);
    process.exitCode = 1;
  }
} else {
  console.error('usage: metron check');
  process.exitCode = 2;
}
