import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Column, Figure, Table as TableComponent } from '../src/parts/table.tsx';

// Node's test runner does not load JSX or CSS. Next handles both for the production caller.
const bundle = buildSync({
  stdin: {
    contents: `export { Table, figure, sorted } from './src/parts/table.tsx';`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  packages: 'external',
  platform: 'node',
  jsx: 'automatic',
  loader: { '.css': 'empty' },
  write: false,
}).outputFiles[0]?.text;
assert.ok(bundle);
const module = { exports: {} };
new Function('module', 'require', bundle)(module, createRequire(import.meta.url));
const { Table, figure, sorted } = module.exports as {
  Table: typeof TableComponent;
  figure: typeof import('../src/parts/table.tsx').figure;
  sorted: typeof import('../src/parts/table.tsx').sorted;
};

const missing: Figure = { value: null, reason: 'No close' };
const change: Column<Figure> = {
  id: 'change',
  title: 'Change',
  meaning: 'Change since yesterday.',
  format: 'percent',
  signed: true,
  get: (value) => value,
};
const name: Column<Figure> = {
  id: 'name',
  title: 'Name',
  meaning: 'Name of the item.',
  format: 'text',
  get: () => 'ZQX',
};

test('a written figure rounds only for display, and what rounds to zero loses sign and colour', () => {
  for (const value of [-0.0004, -0, 0, 0.0004, Number.MIN_VALUE, -Number.MIN_VALUE]) {
    assert.equal(render(figure(value, 'percent', true)), '<span>0.0%</span>');
  }
  assert.equal(render(figure(-0.0005, 'percent', true)), '<span class="loss">-0.1%</span>');
  assert.equal(render(figure(0.0005, 'percent', true)), '<span class="gain">+0.1%</span>');
  assert.equal(render(figure(1850, 'dollars')), '<span>$1,850.00</span>');
  assert.equal(render(figure(0.25, 'percent')), '<span>25.0%</span>');
  assert.equal(render(figure(1.2, 'times')), '<span>1.2×</span>');
  assert.equal(render(figure(10, 'number')), '<span>10</span>');
  assert.match(render(figure(missing, 'dollars')), /title="No close"[^>]*>—<\/summary>No close/);
});

test('sorting uses the unrounded figure and puts unknown figures last in both directions', () => {
  const rows: Figure[] = [missing, 0.0002, 0.0001];
  assert.deepEqual(sorted(rows, change, 'asc'), [0.0001, 0.0002, missing]);
  assert.deepEqual(sorted(rows, change, 'desc'), [0.0002, 0.0001, missing]);
});

test('sorting and folding links keep the page address and work without JavaScript', () => {
  const html = render(
    createElement(Table<Figure>, {
      columns: [name, change],
      rowKey: String,
      rows: [],
      address: '/sample?period=2028',
      sort: { column: 'change', direction: 'asc' },
      folded: ['first'],
      groups: [{ id: 'first', title: 'First', figures: missing, rows: [0.0005] }],
      total: 0,
    }),
  );
  assert.match(html, /href="\/sample\?period=2028&amp;sort=change&amp;direction=desc&amp;fold=first"/);
  assert.match(html, /href="\/sample\?period=2028&amp;sort=change&amp;direction=asc" aria-expanded="false"/);
  assert.doesNotMatch(html, /ZQX/);
  assert.match(html, /title="No close"[^>]*>—<\/summary>/);
  assert.match(html, /<tfoot>.*Total/);
  assert.doesNotMatch(html, /<style/);
});

test('an empty table keeps its headings and replaces even the total with one message', () => {
  const html = render(
    createElement(Table<Figure>, {
      columns: [name, change],
      rowKey: String,
      rows: [],
      address: '/sample',
      total: 0,
    }),
  );
  assert.match(html, /<th scope="col".*>Change<\/a>/);
  assert.match(html, /<tbody><tr><td[^>]*>Nothing to show\.<\/td><\/tr><\/tbody>/);
  assert.doesNotMatch(html, /<tfoot>/);
});

test('a wide table marks phone columns and keeps sortable links for hidden columns when a row expands', () => {
  const columns: Column<number>[] = [
    { id: 'name', title: 'Name', meaning: 'Name.', format: 'text', get: () => 'ZQ1' },
    { id: 'a', title: 'A', meaning: 'A.', format: 'number', get: (row) => row },
    { id: 'b', title: 'B', meaning: 'B.', format: 'number', get: (row) => row },
    { id: 'c', title: 'C', meaning: 'C.', format: 'number', phone: true, get: (row) => row },
    { id: 'd', title: 'D', meaning: 'D.', format: 'number', phone: true, get: (row) => row },
    { id: 'e', title: 'E', meaning: 'E.', format: 'number', get: (row) => row },
  ];
  const html = render(createElement(Table<number>, { columns, rowKey: String, rows: [1], address: '/sample' }));
  assert.match(html, /class="metron-table wide"/);
  assert.match(html, /<th[^>]*class="extra"[^>]*><a[^>]*>B<\/a><\/th>/);
  assert.match(html, /<input type="checkbox" aria-label="Show more columns"/);
  assert.match(html, /<span class="name"><a title="B\." href="\/sample\?sort=b&amp;direction=asc">B<\/a><\/span>/);
  assert.match(html, /<span class="name"><a title="E\." href="\/sample\?sort=e&amp;direction=asc">E<\/a><\/span>/);
  assert.doesNotMatch(html, /<span class="name">C<\/span>/);
  assert.match(html, /<th scope="row">/);
  assert.match(html, /<th scope="col"[^>]*><a/);
  const css = readFileSync(new URL('../src/parts/table.css', import.meta.url), 'utf8');
  assert.match(css, /\.metron-table\.wide tr:has\(input:checked\) \.extra\s*\{[^}]*display:\s*block/);
  assert.match(css, /\.metron-table\.wide \.name\s*\{[^}]*display:\s*block/);
});
