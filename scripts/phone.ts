import { once } from 'node:events';
import { createServer } from 'node:http';
import { chromium, type Page } from 'playwright-core';
import nextConfig from '../next.config.ts';
import holdings from '../src/features/holdings/feature.ts';
import { features, menu, phoneMenuSize } from '../src/features/list.ts';
import type { Feature } from '../src/features/types.ts';

class PhoneError extends Error {}

export async function chrome() {
  try {
    return await chromium.launch({ channel: 'chrome' });
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("distribution 'chrome' is not found"))) {
      throw new PhoneError('Phone check could not launch Chrome');
    }
    const message = 'Phone check skipped because Chrome is missing';
    if (process.env.CI !== undefined) throw new PhoneError(message);
    console.warn(message);
  }
}

export function addresses(list: readonly Feature[]) {
  if (new Set(list.map(({ name }) => name)).size !== list.length) throw new PhoneError('Duplicate phone page');
  const paths = new Set(menu(list).map(({ href }) => href));
  for (const { name, examples = [] } of list) {
    if (!paths.has(`/${name}`) && !examples.length) throw new PhoneError(`Missing phone example for ${name}`);
    for (const example of examples) {
      const url = URL.parse(example, 'http://localhost');
      if (!url || url.pathname !== `/${name}` || example !== url.pathname + url.search + url.hash) {
        throw new PhoneError(`Invalid phone example for ${name}`);
      }
      paths.add(example);
    }
  }
  if (!paths.size) throw new PhoneError('No phone pages');
  paths.add('/'); // The first feature also has a home route.
  return paths;
}

// Runs in Chrome. Measure the actual boxes and text fragments, even inside clipping ancestors.
export function measure() {
  const faults = new Set<string>();
  const heading = document.querySelector('h1')?.textContent ?? 'page';
  function report(element: Element, fault: string) {
    const label = element.getAttribute('aria-label') ?? element.closest('th,h1,h2,h3,h4,h5,h6')?.textContent;
    faults.add(`${fault} <${element.localName}> ${label || heading}`);
  }

  const viewports = document.querySelectorAll<HTMLMetaElement>('meta[name="viewport" i]');
  const viewport = viewports[0];
  const widths = viewport?.content.split(/[,;]/).filter((part) => /^\s*width\s*=/i.test(part));
  if (viewports.length !== 1 || widths?.length !== 1 || !/^\s*width\s*=\s*device-width\s*$/i.test(widths[0] ?? '')) {
    report(viewport ?? document.head, 'expected one viewport width=device-width');
  }

  const width = window.screen.width;
  const bar = document.querySelector('header nav');
  const main = document.querySelector('main');
  if (main && !bar) report(main, 'missing bottom bar');
  if (bar && main) {
    const rect = bar.getBoundingClientRect();
    if (getComputedStyle(bar).position !== 'fixed' || Math.abs(rect.bottom - innerHeight) > 1) {
      report(bar, 'missing bottom bar');
    } else if (
      main.getBoundingClientRect().bottom + scrollY + rect.height >
      document.documentElement.scrollHeight + 1
    ) {
      report(bar, 'covers end of page');
    }
  }

  const figureLines = new Map<Element, number>();
  const range = document.createRange();
  for (const element of document.querySelectorAll('body,body *')) {
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const box = element.getBoundingClientRect();
    const row = element.parentElement?.closest('[data-row]');
    const movable =
      row &&
      element.closest('a[href],button,[role=button]') &&
      !element.closest('table') &&
      !row.querySelector('table') &&
      /^(auto|scroll)$/.test(getComputedStyle(row).overflowX);
    function edge(rect: DOMRect) {
      if (!movable && rect.width && (rect.left < -0.5 || rect.right > width + 0.5)) {
        report(element, 'outside screen');
      }
    }
    edge(box);

    if (element.matches('a[href],button,summary,input,textarea,select,[role=button],[role=link],[onclick]')) {
      const sentence =
        element.matches('a') &&
        getComputedStyle(element).display === 'inline' &&
        [...(element.parentElement?.childNodes ?? [])].some(
          (node) => node.nodeType === Node.TEXT_NODE && /\p{L}/u.test(node.textContent ?? ''),
        );
      if (!sentence && (box.width < 24 || box.height < 24)) report(element, 'tap target under 24 × 24');
    }
    const typing =
      element.matches('textarea,[contenteditable=""],[contenteditable=true]') ||
      (element instanceof HTMLInputElement &&
        ['text', 'email', 'password', 'search', 'tel', 'url', 'number'].includes(element.type));
    if (typing && Number.parseFloat(getComputedStyle(element).fontSize) < 16) {
      report(element, 'field font under 16px');
    }

    const title = element.closest('th,h1,h2,h3,h4,h5,h6,[role=heading]');
    const cell = element.closest('td dd,td');
    for (const node of element.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) continue;
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) edge(rect);
      if (cell && !element.closest('dt') && /\d/.test(node.textContent)) {
        for (const rect of range.getClientRects()) {
          const first = figureLines.get(cell) ?? rect.top;
          if (rect.top !== first) report(element, 'split figure');
          figureLines.set(cell, first);
        }
      }
      if (!title) continue;
      for (const match of node.textContent.matchAll(/[\p{L}\p{N}]+/gu)) {
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const lines = [...range.getClientRects()].map((rect) => rect.top);
        if (new Set(lines).size > 1) report(element, 'split heading word');
      }
    }
  }
  return [...faults];
}

export function browserErrors(page: Page) {
  const faults = new Set<string>();
  page.on('console', (message) => {
    if (message.type() === 'error') faults.add('console error <html>');
  });
  page.on('pageerror', () => faults.add('script error <script>'));
  return faults;
}

async function visit(page: Page, base: string, path: string) {
  const address = new URL(path === '/' ? base : base + path).href;
  const faults = browserErrors(page);
  const response = await page.goto(address);
  if (!response?.ok() || page.url() !== address) return ['failed to load requested page <html>'];
  const heading = page.locator('main h1').first();
  await heading.waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const check = async () => {
    for (const fault of await page.evaluate(measure)) faults.add(fault);
  };
  await check();
  const group = new URL(address).searchParams.get('group');
  const holdingsPath = `/${holdings.name}`;
  if (path.startsWith(`${holdingsPath}?`) && group) {
    const active = page.locator('nav[aria-label="Columns"] a[aria-current]');
    const href = await active.getAttribute('href');
    if (!href || new URL(href, address).searchParams.get('group') !== group) faults.add('wrong group <nav> Columns');
  }
  if (path === holdingsPath) {
    for (const scope of ['row', 'rowgroup']) {
      await page.locator(`tbody th[scope="${scope}"] summary:visible`).first().tap();
      await page.locator(`tbody tr:has(th[scope="${scope}"]) + .row-more`).first().waitFor();
      await check();
    }
  }
  const links = menu(features);
  const checkMenu = async (expected: typeof links) => {
    const visible = await page
      .locator('header nav a:visible')
      .evaluateAll((items: HTMLAnchorElement[]) => items.map((item) => ({ title: item.textContent, href: item.href })));
    if (
      visible.length !== expected.length ||
      expected.some(({ title, href }, i) => visible[i]?.title !== title || visible[i]?.href !== base + href)
    ) {
      faults.add('wrong links <nav> Menu');
    }
  };
  await checkMenu(links.slice(0, phoneMenuSize));
  if (links.length > phoneMenuSize) {
    const more = page.locator('header nav summary:visible').filter({ hasText: /^More$/ });
    if (await more.count()) {
      await more.tap();
      await checkMenu(links);
      await check();
    } else faults.add('missing <summary> More');
  }
  const title = await heading.textContent();
  return [...faults].map((fault) => `${title} ${fault}`);
}

async function run() {
  const paths = addresses(features);
  const browser = await chrome();
  if (!browser) return;
  try {
    const { default: next } = await import('next');
    const app = next({ dev: false });
    try {
      await app.prepare();
      await using server = createServer(app.getRequestHandler());
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new PhoneError('Phone server unavailable');
      const base = `http://127.0.0.1:${address.port}${nextConfig().basePath ?? ''}`;
      for (const width of [390, 360]) {
        for (const colorScheme of ['light', 'dark'] as const) {
          for (const path of paths) {
            const page = await browser.newPage({
              viewport: { width, height: 800 },
              isMobile: true,
              hasTouch: true,
              colorScheme,
            });
            page.setDefaultTimeout(5000);
            const prefix = `${path} ${width}px ${colorScheme}`;
            try {
              for (const fault of await visit(page, base, path)) {
                console.error(prefix, fault);
                process.exitCode = 1;
              }
            } catch {
              console.error(prefix, 'could not check page or unfold holdings <main>');
              process.exitCode = 1;
            } finally {
              await page.close();
            }
          }
        }
      }
    } finally {
      await app.close();
    }
  } finally {
    await browser.close();
  }
}

if (import.meta.main) {
  await run().catch((error) => {
    console.error(error instanceof PhoneError ? error.message : 'Phone check failed');
    process.exitCode = 1;
  });
}
