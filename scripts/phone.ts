import { once } from 'node:events';
import { createServer } from 'node:http';
import { type Browser, chromium, type Page } from 'playwright-core';
import nextConfig from '../next.config.ts';
import { features, menu, phoneMenuSize } from '../src/features/list.ts';
import type { Feature } from '../src/features/types.ts';

export async function chrome() {
  try {
    return await chromium.launch({ channel: 'chrome' });
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("distribution 'chrome' is not found"))) {
      throw new Error('Phone check could not launch Chrome');
    }
    const message = 'Phone check skipped: Chrome is not installed';
    if (process.env.CI !== undefined) throw new Error(message);
    console.warn(message);
  }
}

export function addresses(list: readonly Feature[]) {
  if (new Set(list.map(({ name }) => name)).size !== list.length) throw new Error('Duplicate feature address');
  const paths = new Set(menu(list).map(({ href }) => href));
  for (const { name, examples } of list) {
    if (!paths.has(`/${name}`) && !examples?.length) throw new Error(`${name} needs a phone example`);
    for (const path of examples ?? []) {
      if (path.split('?')[0] !== `/${name}`) {
        throw new Error(`Invalid phone example for ${name}`);
      }
      paths.add(path);
    }
  }
  if (!paths.size) throw new Error('No phone pages');
  return [...paths, '/'];
}

// Runs in Chrome. Measure text too: its box can fit while its contents escape.
function inspect(width: number) {
  const faults = new Set<string>();
  const heading = 'h1,h2,h3,h4,h5,h6,[role="heading"]';
  let title = document.querySelector(heading)?.textContent ?? 'page';
  function fail(element: Element, fault: string) {
    faults.add(`<${element.localName}> ${title}: ${fault}`);
  }
  const viewports = document.querySelectorAll<HTMLMetaElement>('meta[name="viewport" i]');
  const widths = viewports[0]?.content.split(/[,;]/).filter((part) => /^\s*width\s*=/i.test(part));
  if (viewports.length !== 1 || widths?.length !== 1 || !/^\s*width\s*=\s*device-width\s*$/i.test(widths[0] ?? '')) {
    faults.add(`<meta> ${title}: missing device-width viewport`);
  }

  const bar = document.querySelector('header nav');
  const main = document.querySelector('main');
  if (main && !bar) fail(main, 'missing menu');
  if (bar && main) {
    const bounds = bar.getBoundingClientRect();
    if (getComputedStyle(bar).position !== 'fixed' || !bounds.height || Math.abs(bounds.bottom - innerHeight) > 1) {
      fail(bar, 'menu missing from bottom');
    }
    const space = document.documentElement.scrollHeight - (main.getBoundingClientRect().bottom + scrollY);
    if (space < bounds.height - 1) fail(bar, 'menu covers end of page');
  }

  const range = document.createRange();
  const outside = (box: DOMRect) => box.left < -0.5 || box.right > width + 0.5;
  for (const el of document.querySelectorAll('body, body *')) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const box = el.getBoundingClientRect();
    if (el.matches(heading)) title = el.textContent ?? title;
    const row = el.parentElement?.closest('[data-row]');
    const movable =
      row &&
      !el.closest('table') &&
      row.contains(el.closest('a[href],button,[role="button"]')) &&
      /^(auto|scroll)$/.test(getComputedStyle(row).overflowX);
    if (!movable && outside(box)) fail(el, 'past screen edge');

    if (el.matches('a[href],button,summary,input,select,textarea,[role="button"],[role="link"],[onclick]')) {
      const sentence =
        el.matches('a[href]') &&
        getComputedStyle(el).display === 'inline' &&
        Array.from(el.parentNode?.childNodes ?? []).some(
          (node) => node.nodeType === Node.TEXT_NODE && /\p{L}/u.test(node.textContent ?? ''),
        );
      if (!sentence && (box.width < 24 || box.height < 24)) fail(el, 'tap target under 24 × 24');
    }
    if (
      el.matches(
        'textarea,select,[contenteditable]:not([contenteditable=false]),input:not([type=button],[type=submit],[type=reset],[type=checkbox],[type=radio],[type=range],[type=color],[type=file],[type=image])',
      ) &&
      Number.parseFloat(getComputedStyle(el).fontSize) < 16
    )
      fail(el, 'field font under 16px');

    const label = el.closest(`${heading},th`);
    const figure = el.matches('td,th,dd,summary,span') && el.closest('table') && el.textContent?.trim();
    if (figure && /\d/.test(figure) && /^[+−$\d.,%*\s()-]+$/.test(figure)) {
      range.selectNodeContents(el);
      const lines = Array.from(range.getClientRects()).filter((rect) => rect.width);
      const bottom = Math.min(...lines.map((line) => line.bottom));
      if (lines.some((line) => line.top >= bottom)) fail(el, 'split figure');
    }
    for (const text of el.childNodes) {
      if (text.nodeType !== Node.TEXT_NODE || !text.textContent?.trim()) continue;
      range.selectNodeContents(text);
      if (!movable && Array.from(range.getClientRects()).some(outside)) fail(el, 'text past screen edge');
      if (!label) continue;
      for (const match of text.textContent.matchAll(/[\p{L}\p{N}]+/gu)) {
        range.setStart(text, match.index);
        range.setEnd(text, match.index + match[0].length);
        const lines = range.getClientRects();
        if (lines.length > 1 && lines[0]?.top !== lines[lines.length - 1]?.top) {
          fail(label, 'split heading word');
        }
      }
    }
  }
  return { title, faults: [...faults] };
}

export function watch(page: Page) {
  const errors = new Set<string>();
  page.on('console', (message) => {
    if (message.type() === 'error') errors.add('console error');
  });
  page.on('pageerror', () => errors.add('script error'));
  return async () => {
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    const { title, faults } = await page.evaluate(inspect, page.viewportSize()?.width ?? 0);
    return faults.concat([...errors].map((error) => `<html> ${title}: ${error}`));
  };
}

export async function featureReady(page: Page) {
  const main = page.locator('main');
  // Next can finish loading the document before React reveals the streamed feature.
  try {
    await main.locator('[data-feature-loading]').waitFor({ state: 'detached' });
  } catch {
    return false;
  }
  const content = (await main.isVisible()) && (await main.allInnerTexts())[0]?.trim();
  return Boolean(content && !content.startsWith('Could not show '));
}

async function visit(browser: Browser, base: string, path: string, width: number, colorScheme: 'light' | 'dark') {
  const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true, colorScheme });
  page.setDefaultTimeout(5000);
  const check = watch(page);
  const failures: string[] = [];
  const context = `${path} ${width}px ${colorScheme}`;
  let action = '<main> page: could not load';
  async function measure(state = '') {
    for (const fault of await check()) failures.push(`${context} ${state}${fault}`);
  }
  try {
    const url = new URL(path === '/' ? base : base + path);
    const response = await page.goto(url.href);
    const ready = response?.ok() && page.url() === url.href && (await featureReady(page));
    if (!ready) failures.push(`${context} <main> page: did not render`);
    await measure();
    if (!ready) return failures;
    const links = menu(features);
    const more = page.locator('header nav').getByText('More', { exact: true });
    const visible = page.locator('header nav a:visible');
    async function checkMenu(expected: typeof links) {
      const items = await visible.evaluateAll((anchors: HTMLAnchorElement[]) =>
        anchors.map((a) => ({ title: a.textContent, href: a.href })),
      );
      if (
        items.length !== expected.length ||
        expected.some(({ title, href }, i) => items[i]?.title !== title || items[i]?.href !== base + href)
      ) {
        failures.push(`${context} <nav> Menu: wrong pages`);
      }
    }
    await checkMenu(links.slice(0, phoneMenuSize));
    if (links.length > phoneMenuSize) {
      action = '<summary> More: could not toggle menu';
      await more.tap();
      await checkMenu(links);
      await measure('More open ');
      await more.tap();
    }
    const { search, searchParams } = url;
    if (path.split('?')[0] === '/holdings' && (!search || searchParams.has('group'))) {
      const current = page.locator('nav[aria-label="Columns"] a[aria-current]');
      if (!(await current.isVisible()) || (search && (await current.getAttribute('href')) !== search)) {
        failures.push(`${context} <a> Holdings: wrong column group`);
      }
      for (const scope of ['row', 'rowgroup']) {
        const toggle = page.locator(`tbody th[scope="${scope}"] summary`).first();
        // Require an account on the default page. Security-only groups have no account panel.
        if (scope === 'rowgroup' && search && !(await toggle.count())) continue;
        action = `<summary> Holdings: could not unfold ${scope}`;
        await toggle.evaluate((element) => element.scrollIntoView({ block: 'center' }));
        await toggle.tap();
        await page.locator(`tr:has(th[scope="${scope}"] details[open]) + tr`).first().waitFor();
        await measure(`${scope} open `);
      }
    }
  } catch {
    failures.push(`${context} ${action}`);
  } finally {
    await page.close();
  }
  return failures;
}

async function run(browser: Browser, paths: string[]) {
  const { default: next } = await import('next');
  const app = next({ dev: false });
  const server = createServer(app.getRequestHandler());
  try {
    await app.prepare();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Phone server failed to listen');
    const base = `http://127.0.0.1:${address.port}${nextConfig().basePath ?? ''}`;
    const faults = new Set<string>();
    for (const width of [390, 360]) {
      for (const scheme of ['light', 'dark'] as const) {
        for (const path of paths) {
          for (const failure of await visit(browser, base, path, width, scheme)) faults.add(failure);
        }
      }
    }
    for (const fault of faults) console.error(fault);
    if (faults.size) process.exitCode = 1;
  } finally {
    server.close();
    await app.close();
  }
}

if (import.meta.main) {
  const paths = addresses(features);
  const browser = await chrome();
  if (browser) {
    try {
      await run(browser, paths);
    } catch (error) {
      console.error('scripts/phone.ts run failed', error instanceof Error ? error.name : 'Error');
      process.exitCode = 1;
    } finally {
      await browser.close();
    }
  }
}
