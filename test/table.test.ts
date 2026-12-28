import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Column, Figure } from '../src/parts/table.tsx';

// Node strips types from .ts files but does not read JSX.
const hooks = registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.tsx')) return next(url, context);
    const { code } = transformSync(readFileSync(new URL(url)), { loader: 'tsx', jsx: 'automatic' });
    return { format: 'module', shortCircuit: true, source: code };
  },
});
const { figure, sorted, Table } = await import('../src/parts/table.tsx');
hooks.deregister();

const missing = { value: null, reason: 'No close' };
const change: Column<Figure> = {
  id: 'change',
  title: 'Change',
  meaning: 'Change since yesterday.',
  format: 'percent',
  get: (value) => value,
};

test('a change written as zero loses both its sign and its colour', () => {
  for (const value of [-0.0004, 0, 0.0004]) {
    assert.equal(render(figure(value, 'percent')), '<span>0.0%</span>');
  }
  assert.equal(render(figure(-0.0005, 'percent')), '<span class="loss">-0.1%</span>');
  assert.equal(render(figure(0.0005, 'percent')), '<span class="gain">+0.1%</span>');
});

test('unknown figures sort last in both directions even when the known figures look equal', () => {
  const rows = [missing, 0.0002, 0.0001];
  assert.deepEqual(sorted(rows, change, 'asc'), [0.0001, 0.0002, missing]);
  assert.deepEqual(sorted(rows, change, 'desc'), [0.0002, 0.0001, missing]);
});

test('sorting keeps the folded group and opening it keeps the sort and the page filter', async () => {
  const name: Column<Figure> = {
    id: 'name',
    title: 'Name',
    meaning: 'Name of the item.',
    format: 'text',
    get: () => 'ZQX',
  };
  const html = render(
    await Table<Figure>({
      columns: [name, change],
      rowKey: String,
      rows: [],
      address: '/sample?period=2028',
      sort: { column: 'change', direction: 'asc' },
      folded: ['first'],
      groups: [{ id: 'first', title: 'First', figures: missing, rows: [1] }],
      total: 0,
      nonce: 'sample',
    }),
  );
  assert.match(html, /href="\/sample\?period=2028&amp;sort=change&amp;direction=desc&amp;fold=first"/);
  assert.match(html, /href="\/sample\?period=2028&amp;sort=change&amp;direction=asc" aria-expanded="false"/);
  assert.doesNotMatch(html, /ZQX/);
  assert.match(html, /title="No close"[^>]*>—<\/summary>/);
  assert.match(html, /<tfoot>.*Total/);
});

test('an empty table keeps its headings and replaces even the total with one message', async () => {
  const html = render(
    await Table<Figure>({ columns: [change], rows: [], rowKey: String, address: '/sample', total: 0, nonce: 'sample' }),
  );
  assert.match(html, /<th scope="col".*>Change<\/a>/);
  assert.match(html, /<tbody><tr><td[^>]*>Nothing to show\.<\/td><\/tr><\/tbody>/);
  assert.doesNotMatch(html, /<tfoot>/);
});
