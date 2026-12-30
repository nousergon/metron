import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addresses, chrome, featureReady, watch } from '../scripts/phone.ts';
import { groupKey, groups } from '../src/features/holdings/groups/list.ts';
import { features } from '../src/features/list.ts';

test('a page outside the menu cannot silently miss the phone check', () => {
  const first = features[0];
  assert.ok(first);
  const visible = { ...first, menu: true, examples: [] };
  const hidden = { ...visible, name: 'detail', menu: false };
  assert.throws(() => addresses([visible, hidden]), /detail needs/);
  const examples = ['/detail?symbol=ZQA'];
  assert.deepEqual(addresses([visible, { ...hidden, examples }]), [`/${first.name}`, ...examples, '/']);
  assert.throws(() => addresses([{ ...hidden, examples: ['/'] }]), /Invalid/);
});

test('a repeated address cannot hide a second feature from the phone check', () => {
  const first = features[0];
  assert.ok(first);
  assert.throws(() => addresses([first, { ...first, menu: false }]), /Duplicate/);
});

test('no registered holdings column group escapes the phone check', () => {
  const paths = addresses(features);
  for (const group of groups) {
    assert.ok(
      paths.some(
        (path) =>
          path.startsWith('/holdings?') && new URLSearchParams(path.split('?')[1]).get('group') === groupKey(group),
      ),
    );
  }
});

const viewport = '<meta name="viewport" content="width=device-width, initial-scale=1">';
const wide = 'style="width:500px"';
const narrow = 'style="width:12px;overflow-wrap:anywhere"';
const cases = [
  ['clipped child', `<div style="overflow:hidden"><div ${wide}>Wide</div></div>`, 'past screen edge'],
  ['left edge', '<div style="margin-left:-30px">Left</div>', 'past screen edge'],
  [
    'scrolling table',
    `<div style="overflow:auto"><table ${wide}><tr><td>Wide</td></tr></table></div>`,
    'past screen edge',
  ],
  ['table marked as a row', `<table data-row ${wide}><tr><td>Wide</td></tr></table>`, 'past screen edge'],
  [
    'table inside a row',
    `<div data-row style="overflow:auto"><table ${wide}><tr><td>Wide</td></tr></table></div>`,
    'past screen edge',
  ],
  ['unbounded text', `<div style="white-space:nowrap;overflow:hidden">${'W'.repeat(80)}</div>`, 'past screen edge'],
  ['split number', `<table><tr><td><div ${narrow}>90.00</div></td></tr></table>`, 'split figure'],
  ['split across elements', '<table><tr><td><span>$5</span><br>.00</td></tr></table>', 'split figure'],
  ['broken title', `<h2 ${narrow}>Holdings</h2>`, 'split heading word'],
  ['broken column', `<table><tr><th><div ${narrow}>Value</div></th></tr></table>`, 'split heading word'],
  ['short button', '<button style="height:20px">Action</button>', 'tap target'],
  ['narrow link', '<a href="/">X</a>', 'tap target'],
  ['menu separator is not a sentence', '<nav><a href="/">X</a> · <a href="/">Y</a></nav>', 'tap target'],
  ['small input', '<input style="font-size:15px">', 'field font'],
  [
    'bar covers last line',
    '<header><nav style="position:fixed;bottom:0;height:48px">Menu</nav></header><main style="height:100vh">End</main>',
    'covers end',
  ],
  ['missing viewport', '', 'missing device-width'],
  ['conflicting viewport', '<meta name="viewport" content="width=980">', 'missing device-width'],
  [
    'blocked style',
    `<meta http-equiv="Content-Security-Policy" content="style-src 'none'"><style>p{color:red}</style>`,
    'console error',
  ],
] as const;

test('phone layout faults cannot pass inside a page that fits', async (t) => {
  const browser = await chrome();
  if (!browser) return t.skip('Chrome unavailable');
  t.after(() => browser.close());
  async function faults(html: string) {
    assert.ok(browser);
    const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
    const check = watch(page);
    try {
      await page.setContent(`<!doctype html>${html}`);
      return await check();
    } finally {
      await page.close();
    }
  }
  await t.test('the loading fallback cannot be measured in place of a streamed column group', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent('<main style="height:100px"><div hidden>Holdings</div></main>');
      assert.equal(await featureReady(page), false);
      await page.setContent(`<main><p data-feature-loading>Loading …</p></main>`);
      const ready = featureReady(page);
      await page.evaluate(() => {
        const fallback = document.querySelector('[data-feature-loading]');
        if (fallback) {
          setTimeout(() => {
            fallback.outerHTML = '<h1>Holdings</h1><a href="?group=today" aria-current="true">Today</a>';
          }, 100);
        }
      });
      assert.equal(await ready, true);
      assert.equal(await page.locator('main a[aria-current]').isVisible(), true);
    } finally {
      await page.close();
    }
  });
  for (const [name, body, fault] of cases) {
    await t.test(name, async () => {
      const errors = await faults((body ? viewport : '') + body);
      assert.ok(
        errors.some((message) => message.includes(fault)),
        errors.join('\n'),
      );
    });
  }
  await t.test('a scrolling button row and a link in a sentence fit', async () => {
    assert.deepEqual(
      await faults(`${viewport}
      <h1>About</h1><p>See <a href="/">A</a> here.</p>
      <div hidden ${wide}>Hidden</div>
      <div data-row style="overflow-x:auto"><button style="width:500px;height:30px">Next</button></div>
      <table><tr><th>Day</th><td>50.00</td></tr></table>
      <input style="font-size:16px;height:30px">`),
      [],
    );
  });
});
