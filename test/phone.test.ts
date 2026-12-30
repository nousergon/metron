import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addresses, browserErrors, chrome, measure } from '../scripts/phone.ts';
import { features, menu } from '../src/features/list.ts';
import type { Feature } from '../src/features/types.ts';

test('a page outside the menu cannot escape the phone check', () => {
  const first = features[0];
  assert.ok(first);
  const hidden: Feature = { ...first, name: 'detail', menu: false, examples: [] };
  assert.deepEqual(menu([hidden]), []);
  assert.throws(() => addresses([hidden]), /Missing phone example/);
  const path = '/detail?symbol=ZQA';
  const paths = addresses([{ ...hidden, examples: [path] }]);
  assert.ok(paths.has(path));
  assert.ok(!paths.has('/detail'));
  for (const example of ['/about', '//localhost/detail', '/about/../detail']) {
    assert.throws(() => addresses([{ ...hidden, examples: [example] }]), /Invalid phone example/);
  }
  assert.throws(() => addresses([first, first]), /Duplicate phone page/);
});

test('the home route is checked as well as the named first feature', () => {
  const first = features[0];
  assert.ok(first);
  const paths = addresses(features);
  assert.ok(paths.has(`/${first.name}`));
  assert.ok(paths.has('/'));
});

test('phone measurements catch faults even when the document fits', async (t) => {
  const browser = await chrome();
  if (!browser) return t.skip('Chrome is missing');
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
  const errors = browserErrors(page);
  const viewport = '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">';
  const wide = '<table style="width:600px"><tr><td>50</td></tr></table>';
  const cases = [
    ['clipped table', `<div style="overflow:hidden">${wide}</div>`, 'outside screen <table>'],
    ['scrolling table', `<div style="overflow:auto">${wide}</div>`, 'outside screen <table>'],
    ['marked table', wide.replace('<table', '<table data-row'), 'outside screen <table>'],
    ['marked wrapper', `<div data-row style="overflow:auto">${wide}</div>`, 'outside screen <table>'],
    [
      'covered end',
      '<header><nav style="position:fixed;bottom:0;height:40px">Pages</nav></header><main style="height:100vh">End</main>',
      'covers end',
    ],
    ['left edge', '<div style="margin-left:-50px">Left</div>', 'outside screen <div>'],
    ['text overflow', `<p style="white-space:nowrap">${'ZQ'.repeat(60)}</p>`, 'outside screen <p>'],
    [
      'wrapped number',
      '<table><tr><td><span style="display:block;width:1ch;word-break:break-all">50</span></td></tr></table>',
      'split figure',
    ],
    [
      'broken column',
      '<table style="table-layout:fixed;width:2ch"><tr><th style="word-break:break-all">Value</th></tr></table>',
      'split heading',
    ],
    ['broken heading', '<h2 style="width:1ch;word-break:break-all">Account</h2>', 'split heading'],
    ['split across elements', '<table><tr><td>5<br>0</td></tr></table>', 'split figure'],
    ['links without prose', '<p><a href="/">A</a> <a href="/">B</a></p>', 'tap target'],
    ['short button', '<button style="height:20px">More</button>', 'tap target'],
    ['narrow link', '<a href="/" style="display:block;width:20px;height:30px">A</a>', 'tap target'],
    ['small type', '<input style="height:30px;font-size:15px">', 'field font'],
  ] as const;
  for (const [name, body, fault] of cases) {
    await t.test(name, async () => {
      await page.setContent(`${viewport}<h1>Sample</h1>${body}`);
      const problems = await page.evaluate(measure);
      assert.ok(
        problems.some((problem) => problem.includes(fault)),
        problems.join('\n'),
      );
    });
  }
  await t.test('missing or conflicting viewport widths', async () => {
    for (const meta of [
      '',
      `${viewport}<meta name="viewport" content="width=900">`,
      '<meta name="viewport" content="width=device-width, width=900">',
    ]) {
      await page.setContent(`${meta}<h1>Sample</h1>`);
      assert.match((await page.evaluate(measure)).join(), /expected one viewport width=device-width/);
    }
  });
  await t.test('a sentence link and scrolling buttons fit', async () => {
    await page.setContent(`${viewport}
      <h1>Sample</h1><p>Read <a href="/">it</a> here.</p>
      <div hidden>${wide}</div>
      <div data-row style="overflow:auto;white-space:nowrap">
        <button style="width:300px;height:24px">One</button>
        <button style="width:300px;height:24px">Two</button>
      </div>
      <input style="font-size:16px;height:24px">
      <table><tr><th>Net value</th><td>50</td></tr></table>`);
    assert.deepEqual(await page.evaluate(measure), []);
    assert.equal(errors.size, 0);
  });
  await t.test('a blocked style reaches the console', async () => {
    await page.setContent(`${viewport}<meta http-equiv="Content-Security-Policy" content="style-src 'none'">
      <h1 style="color:red">Sample</h1>`);
    assert.ok(errors.has('console error <html>'));
  });
});
