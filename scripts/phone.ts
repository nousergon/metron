import { once } from 'node:events';
import { createServer } from 'node:http';
import { type Browser, type ConsoleMessage, chromium, type Page } from 'playwright-core';

export async function chrome() {
  try {
    return await chromium.launch({ channel: 'chrome' });
  } catch (error) {
    if (error instanceof Error && error.message.includes("distribution 'chrome' is not found")) return;
    throw new Error('Could not start Chrome');
  }
}

const viewport = { width: 390, height: 844 };

export function phone(browser: Browser) {
  return browser.newPage({ viewport, hasTouch: true, isMobile: true });
}

export async function measure(page: Page, address: string) {
  let consoleError = false;
  function onConsole(message: ConsoleMessage) {
    if (message.type() === 'error') consoleError = true;
  }
  page.on('console', onConsole);
  try {
    // The choices of the address before would change this one.
    await page.context().clearCookies();
    const response = await page.goto(address, { waitUntil: 'networkidle' });
    if (response && !response.ok()) throw new Error('Page failed to load');
    const result = await page.evaluate((width) => {
      for (const details of document.querySelectorAll('details')) details.open = true;

      const failures = new Set<string>();
      function firstWords(element: Element) {
        // biome-ignore lint/performance/useDomNodeTextContent: report only the words the browser shows.
        const text = element instanceof HTMLElement ? element.innerText : element.textContent;
        return text.trim().split(/\s+/).slice(0, 5).join(' ') || element.localName;
      }
      function report(check: string, element: Element) {
        failures.add(`${check}: ${firstWords(element)}`);
      }

      const visible = { visibilityProperty: true, opacityProperty: true };
      if (document.documentElement.clientWidth !== width) report('viewport width', document.body);
      for (const element of document.querySelectorAll<HTMLElement | SVGElement>('*')) {
        if (!element.checkVisibility(visible)) continue;
        const box = element.getBoundingClientRect();
        if (box.left < 0 || box.right > width) report('width', element);
        if (element.tabIndex >= 0) {
          if (box.height < 24 && !element.matches('p a')) report('height', element);
          if (element.matches('input, select, textarea') && Number.parseFloat(getComputedStyle(element).fontSize) < 16)
            report('font', element);
        }
      }

      const range = document.createRange();
      const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = texts.nextNode(); node; node = texts.nextNode()) {
        const parent = node.parentElement;
        if (!parent?.checkVisibility(visible)) continue;
        for (const word of (node.textContent ?? '').matchAll(/\S+/g)) {
          range.setStart(node, word.index);
          range.setEnd(node, word.index + word[0].length);
          if (new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size > 1) report('word', parent);
        }
      }
      const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('nav a[href]'), (link) => link.href);
      return { failures: [...failures], links, title: firstWords(document.body) };
    }, viewport.width);
    if (consoleError) result.failures.push(`console error: ${result.title}`);
    return result;
  } finally {
    page.off('console', onConsole);
  }
}

async function check(browser: Browser) {
  const hostname = '127.0.0.1';
  await using server = createServer();
  server.listen(0, hostname);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  const { port } = address;
  const { default: next } = await import('next');
  const app = next({ dev: false, hostname, port });
  try {
    await app.prepare();
    const handle = app.getRequestHandler();
    server.on('request', (request, response) => {
      // Chrome asks the origin for an icon even when the app is mounted below it.
      if (request.url === '/favicon.ico') response.writeHead(204).end();
      else void handle(request, response);
    });
    await using page = await phone(browser);
    const origin = `http://${hostname}:${port}`;
    const home = `${origin}${process.env.METRON_BASE_PATH || '/'}`;
    // No link of a menu leads to the other two.
    const addresses = new Set([home, `${home}?hide=fund`, `${home}?prices=close`]);
    for (const url of addresses) {
      const { failures, links } = await measure(page, url).catch(() => ({
        failures: ['page measurement failed'],
        links: [],
      }));
      if (!links.length && !failures.length) failures.push('missing navigation');
      for (const failure of failures) {
        console.error(url.slice(origin.length), failure);
        process.exitCode = 1;
      }
      // Every mix of the other choices is opened for every account, but no mix of accounts: those alone are hundreds.
      // What is hidden, or has no quotes, makes a page shorter, so one address of each is enough.
      const { searchParams } = new URL(url);
      if (['accounts', 'hide', 'prices'].some((field) => searchParams.has(field))) continue;
      for (const link of links) {
        const address = new URL(link);
        if (address.origin !== origin) throw new Error('Unexpected navigation');
        // The mark for the next visit leads to the address without it.
        address.searchParams.delete('keep');
        // The same choices in another order are the same page.
        address.searchParams.sort();
        addresses.add(address.href);
      }
    }
  } finally {
    await app.close();
  }
}

if (import.meta.main) {
  try {
    await using browser = await chrome();
    if (!browser) {
      console.error('Phone check skipped: Chrome is not installed.');
      if (process.env.CI !== undefined) process.exitCode = 1;
    } else {
      await check(browser);
    }
  } catch {
    console.error('Phone check failed');
    process.exitCode = 1;
  }
}
