import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Chart as ChartComponent } from '../src/parts/chart.tsx';
import { datedPoints, dayMarks, dayPosition, linePath, marks, valueRow } from '../src/parts/scale.ts';
import { same } from './same.ts';

function covers(low: number, high: number) {
  const ticks = marks(low, high);
  assert.ok(ticks.length >= 3 && ticks.length <= 6);
  assert.ok(ticks.every(Number.isFinite));
  const first = ticks[0] ?? NaN;
  assert.ok(first <= low);
  assert.ok((ticks.at(-1) ?? NaN) >= high);
  const step = (ticks[1] ?? NaN) - first;
  const factor = step / 10 ** Math.round(Math.log10(step));
  assert.ok([0.5, 1, 2].some((round) => Math.abs(factor - round) < 1e-6));
  same(
    ticks.slice(1).map((tick, i) => tick - (ticks[i] ?? NaN)),
    ticks.slice(1).map(() => step),
  );
}

test('round marks enclose decimal, negative, flat and million-scale data', () => {
  covers(98.2, 104.9);
  covers(-0.31, 0.02);
  covers(100, 100);
  const million = 10 ** 6;
  covers(million + 98.2, million + 104.9);
});

test('round marks never snap inward or overflow the span', () => {
  covers(100 - 2 ** -46, 101);
  covers(0, 1 + Number.EPSILON);
  covers(1e-101, 2e-101);
  covers(-1e308, 1e308);
  assert.throws(() => marks(0, Infinity), RangeError);
  assert.throws(() => marks(-Number.MAX_VALUE, Number.MAX_VALUE), RangeError);
});

test('data on a tick aligns with its row even when the span overflows or is subnormal', () => {
  for (const ticks of [marks(-1e308, 1e308).reverse(), marks(0, Number.MIN_VALUE).reverse()]) {
    assert.deepEqual(
      ticks.map((value) => valueRow(ticks, value)),
      ticks.map((_, i) => i),
    );
  }
  assert.equal(valueRow([10, 5, 0], 2.5), 1.5);
});

const start = '2028-01-07';
const day = 86_400_000;
const date = (offset: number) => new Date(Date.parse(start) + offset * day).toISOString().slice(0, 10);
const points = (...values: (number | null)[]) => values.map((value, index) => ({ day: date(index), value }));
const x = (time: number) => (time - Date.parse(start)) / day;
const y = (value: number) => 10 - value;

test('a null splits a stroke and a single observation between gaps remains a dot', () => {
  const withGaps = datedPoints(points(1, 0, null, 4, null, 5, 6));
  assert.deepEqual(linePath(withGaps, x, y), {
    stroke: 'M0 9L1 10M5 5L6 4',
    dots: 'M3 6h0',
    end: { x: 6, y: 4 },
  });
});

test('weekends occupy calendar space, and long axes omit crowded month starts', () => {
  const weekend = datedPoints([{ day: date(3), value: 3 }, ...points(1)]);
  const position = (time: number) => 6 * dayPosition(Date.parse(start), Date.parse(date(6)), time);
  assert.equal(linePath(weekend, position, y).stroke, 'M0 9L3 7');
  const first = Date.parse('2028-01-28');
  const last = Date.parse('2028-07-01');
  assert.deepEqual(dayMarks(first, last), [
    { at: (Date.parse('2028-02-01') - first) / (last - first), label: 'Feb' },
    { at: (Date.parse('2028-04-01') - first) / (last - first), label: 'Apr' },
    { at: (Date.parse('2028-06-01') - first) / (last - first), label: 'Jun' },
  ]);
});

test('invalid and repeated days or nonfinite observations cannot reach the drawing or table', () => {
  for (const day of ['2028-02-30', '2028-13-01', '2028-1-01', '+010000-01']) {
    assert.throws(() => datedPoints([{ day, value: 5 }]), { message: 'Invalid chart day' });
  }
  assert.throws(() => datedPoints([...points(5), ...points(null)]), { message: 'Repeated chart day' });
  assert.throws(() => datedPoints(points(NaN)), { message: 'Invalid chart value' });
});

// Node's test runner does not load JSX or CSS. Next handles both for the production caller.
const bundle = buildSync({
  stdin: {
    contents: `export { Chart } from './src/parts/chart.tsx';
export { default as About } from './src/features/about/page.tsx';`,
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
const { Chart, About } = module.exports as {
  Chart: typeof ChartComponent;
  About: typeof import('../src/features/about/page.tsx').default;
};

test('About renders the shared chart from its sample history', async () => {
  const { sample } = await import('../src/data/sample.ts');
  const html = renderToStaticMarkup(createElement(About, { ...sample, query: {} }));
  assert.match(html, /<figcaption>Sample account values \(last \d+ days\)<\/figcaption>/);
  assert.match(html, /<svg[^>]+role="img"/);
  assert.match(html, /<td>2029-12-31<\/td><td>\$/);
});

test('the server drawing and closed table preserve close values and identify unavailable lines', () => {
  for (const format of ['plain', 'dollars', 'percent'] as const) {
    const lines = [
      { name: 'ZQ1', points: points(0.5, 0.5000000000000001) },
      { name: 'ZQ2', points: points(null) },
    ];
    const html = renderToStaticMarkup(createElement(Chart, { title: 'Sample', lines, format }));
    assert.match(html, /role="img" aria-labelledby="[^"]+" aria-describedby="[^"]+"/);
    assert.match(html, /<details><summary>Data table<\/summary><table>/);
    assert.match(html, /Data unavailable: ZQ2/);
    assert.doesNotMatch(html, /style=/);
    const values = [...html.matchAll(/<td>([^<]+)<\/td><\/tr>/g)].map((match) => match[1]);
    assert.equal(new Set(values).size, 3);
    const labels = [...html.matchAll(/<span>([^<]+)<\/span>/g)].map((match) => match[1]);
    assert.ok(labels.length >= 3);
    assert.equal(new Set(labels).size, labels.length);

    const unavailable = renderToStaticMarkup(createElement(Chart, { title: 'Sample', lines: lines.slice(1), format }));
    assert.match(unavailable, /Data unavailable\./);
    assert.doesNotMatch(unavailable, /<svg/);
  }
});

test('sparse series do not inflate two charts into a grid of missing cells', () => {
  const lines = Array.from({ length: 6 }, (_, index) => ({
    name: `ZQ${index + 1}`,
    points: Array.from({ length: 500 }, (_, offset) => offset)
      .filter((offset) => offset % 6 === index)
      .map((offset) => ({ day: date(offset), value: 1e6 + Math.sin(offset) })),
  }));
  const html = renderToStaticMarkup(createElement(Chart, { title: 'Sample', lines, format: 'dollars' }));
  assert.equal((html.match(/<td>/g) ?? []).length, 1000);
  // Allow room for the Next page shell, plus a second copy of the markup in its payload.
  assert.ok(Buffer.byteLength(html + JSON.stringify(html)) * 2 < 250_000);
});
