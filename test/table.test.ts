import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sample } from '../src/data/sample.ts';
import { calculate, type Row } from '../src/features/holdings/calculate.ts';
import { groups } from '../src/features/holdings/groups/list.ts';
import type { Query } from '../src/parts/table-address.ts';

// Next loads JSX and CSS in production; bundle the table for Node as in holdings.test.ts.
const bundle = buildSync({
  entryPoints: ['src/parts/table.tsx'],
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
const { Table } = module.exports as typeof import('../src/parts/table.tsx');

const { sections } = calculate(sample);
const rows = sections.flatMap(({ rows }) => rows);
// Every row has a name of its own, so that the order can be read from the table.
const named = rows.map((row, index) => ({ ...row, name: `ZQ${index}` }));
const views = [...groups.map((group) => [group]), groups];
const keys = [...new Set(groups.flatMap(({ columns }) => columns.map(({ key }) => key)))];

function sortOf([, , href = '']: RegExpExecArray) {
  return new URLSearchParams(href.replaceAll('&amp;', '&')).get('sort') ?? '';
}

function show(view: (typeof views)[number], query: Query) {
  const [only, ...more] = view;
  const html = renderToStaticMarkup(
    createElement(Table<Row>, {
      query,
      columns: [
        { key: 'symbol', title: 'Symbol', get: ({ name }) => name },
        ...(more.length || !only ? [] : only.columns),
      ],
      groups: more.length ? view : undefined,
      sections: [{ rows: named }],
      total: null,
      empty: '',
    }),
  );
  const heads = [...html.matchAll(/<th scope="col"([^>]*)><a href="\?([^"]+)">/g)];
  return {
    order: [...html.matchAll(/<th scope="row">.*?(ZQ\d+)</g)].map(([, name]) => name),
    marks: heads.filter(([, attributes]) => attributes?.includes('aria-sort')).map(sortOf),
    links: heads.map(sortOf),
  };
}

test('the order of the rows is lost when the group of columns changes', () => {
  const given = named.map(({ name }) => name);
  let moved = 0;
  for (const column of keys) {
    for (const direction of ['asc', 'desc']) {
      const query = { sort: column, direction };
      const orders = new Set<string>();
      for (const view of views) {
        const times = view.flatMap(({ columns }) => columns).filter(({ key }) => key === column).length;
        const { order, marks } = show(view, query);
        // Marked wherever it stands, also twice; where it doesn't stand, the rows keep the order they had.
        assert.deepEqual(marks, Array(times).fill(column), column);
        if (times) orders.add(order.join());
        else assert.deepEqual(order, given, column);
      }
      assert.equal(orders.size, 1, `${column} ${direction}`);
      if (!orders.has(given.join())) moved++;
    }
  }
  assert.ok(moved > keys.length, 'the sample sorts too few columns');
});

test('a click on a column of all groups sorts by a name that one group does not know', () => {
  const all = show(groups, {});
  assert.deepEqual(all.links, ['symbol', ...groups.flatMap(({ columns }) => columns.map(({ key }) => key))]);
  for (const view of views) for (const link of show(view, {}).links) assert.ok(all.links.includes(link), link);
  // An address from before names a group too. It is an unknown column.
  const old = show(groups, { sort: 'Today-day', direction: 'asc' });
  assert.deepEqual([old.marks, old.order], [[], all.order]);
});

test('two columns with the same key show different figures, so a sort by it is right for one of them', () => {
  const columns = groups.flatMap((group) => group.columns);
  let twice = 0;
  for (const [index, column] of columns.entries()) {
    const before = columns.findIndex(({ key }) => key === column.key);
    const first = columns[before];
    if (!first || before === index) continue;
    twice++;
    assert.equal(column.format, first.format, column.key);
    for (const row of rows) assert.deepEqual(column.get(row), first.get(row), column.key);
  }
  assert.ok(twice, 'no two groups share a column');
});
