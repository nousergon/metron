import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { chrome, crawl, measure, phone, unlinked } from '../scripts/phone.ts';

const browser = await chrome();
after(() => browser?.close());

const tableCss = readFileSync(new URL('../src/parts/table.css', import.meta.url), 'utf8');
const pages = [
  ['element past the edge', '<details><div style="width:400px">Too wide</div></details>', 'width: Too wide'],
  ['word split across lines', '<div style="width:2ch;overflow-wrap:anywhere">Broken</div>', 'word: Broken'],
  ['short focus target', '<div tabindex="0" style="height:20px">Short</div>', 'height: Short'],
  ['small input text', '<input style="height:24px;font-size:15px">', 'font: input'],
  ['error during load', '<p>Page</p><script>console.error("ZQ")</script>', 'console error: Page'],
  [
    'a narrow table keeps hyphenated dates and expanded labels intact',
    `<style>${tableCss}</style><div style="width:6ch">
      <table class="metron-table"><tbody><tr><th>As of <time>2029-12-31</time></th></tr></tbody></table>
      <table class="metron-table"><tbody><tr class="row-more"><td>
        <dl><div><dt><a href="/">20-day mean</a></dt><dd>5</dd></div></dl>
      </td></tr></tbody></table>
    </div><p><a href="/">Link</a></p><select style="height:24px;font-size:16px"></select>`,
    null,
  ],
] as const;

for (const [name, html, failure] of pages) {
  test(name, async (t) => {
    if (!browser) return t.skip('Chrome is not installed');
    const page = await phone(browser);
    t.after(() => page.close());
    const source = `<!doctype html><meta name="viewport" content="width=device-width">${html}`;
    const { failures } = await measure(page, `data:text/html,${encodeURIComponent(source)}`);
    assert.deepEqual(failures, failure ? [failure] : []);
  });
}

/** Crawls invented pages, each with the links of its menus. `null` doesn't load. */
async function visits(home: string, listed: string[], pages: string[], menus: Record<string, string[] | null>) {
  const opened: string[] = [];
  const { origin } = new URL(home);
  const failures = await crawl(home, listed, pages, async (address) => {
    const path = address.slice(origin.length);
    opened.push(path);
    const links = menus[path] === undefined ? [home.slice(origin.length)] : menus[path];
    if (!links) throw new Error('ZQ');
    return { failures: [], links: links.map((link) => origin + link) };
  });
  return { opened, failures: failures.map(([path, failure]) => `${path} ${failure}`) };
}

test('a view that no menu links to is not measured, or one that it links to is measured twice', async () => {
  const listed = ['/?group=all&b=1', '/zq'];
  const expected = ['/', '/?b=1&group=all', '/zq', '/tax'];
  // First no menu links to them, then one does, in another order and with the mark for the next visit.
  for (const more of [[], ['/?group=all&keep=group&b=1', '/zq', '/zq?keep=group']]) {
    const result = await visits('http://zq.example/', listed, ['/', '/tax'], { '/': ['/', '/tax', ...more] });
    assert.deepEqual(result, { opened: expected, failures: [] });
  }
  const below = { '/metron': ['/metron', '/metron/tax'] };
  const mounted = await visits('http://zq.example/metron', ['/?group=all', '/zq'], ['/', '/tax'], below);
  assert.deepEqual(mounted, {
    opened: ['/metron', '/metron?group=all', '/metron/zq', '/metron/tax'],
    failures: [],
  });
});

test('a page that is in no menu and not in the list, or that does not load, passes', async () => {
  const pages = ['/', '/tax', '/new'];
  const home = 'http://zq.example/';
  const menu = { '/': ['/', '/tax?year=2028'] };
  assert.deepEqual((await visits(home, [], pages, menu)).failures, ['/new not measured']);
  assert.deepEqual((await visits(home, ['/new?symbol=ZQA'], pages, menu)).failures, []);
  assert.deepEqual((await visits(home, ['/new'], pages, { ...menu, '/new': null })).failures, [
    '/new page measurement failed',
    '/new not measured',
  ]);
  assert.deepEqual((await visits(home, [], ['/'], { '/': [] })).failures, ['/ missing navigation']);
});

test('the list loses a view that is measured only through it', () => {
  // Pull request 295 took the links of the first page out of its menu, and nothing measured "All" any more.
  assert.ok(unlinked.includes('/?group=all'));
});
