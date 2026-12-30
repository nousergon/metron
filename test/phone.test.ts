import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { chrome, measure, phone } from '../scripts/phone.ts';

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
