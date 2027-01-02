import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sample } from '../src/data/sample.ts';

// Next loads JSX in production; bundle the part for Node as in holdings.test.ts.
const bundle = buildSync({
  entryPoints: ['src/parts/notices.tsx'],
  bundle: true,
  packages: 'external',
  platform: 'node',
  jsx: 'automatic',
  write: false,
}).outputFiles[0]?.text;
assert.ok(bundle);
const module = { exports: {} };
new Function('module', 'require', bundle)(module, createRequire(import.meta.url));
const { Notices } = module.exports as typeof import('../src/parts/notices.tsx');

// From a Monday to the next Tuesday, with a Monday on which nothing trades.
const tradingDays = ['2030-01-14', '2030-01-15', '2030-01-16', '2030-01-17', '2030-01-18', '2030-01-22'];
const friday = '2030-01-18';
const tuesday = '2030-01-22';

/** What every page says at that time in New York, without its marks. */
function said(
  time: string,
  evening: string,
  shares: Record<string, string> = { 'ZQ One': evening, 'ZQ Two': evening },
  days = tradingDays,
) {
  const evenings = [{ day: '2030-01-14' }, { day: evening }];
  const html = renderToStaticMarkup(
    createElement(Notices, {
      now: `${time}-05:00`,
      // The market's file has a day only once it is over.
      freshness: { tradingDays: days.filter((day) => `${day}T16:30` < time), sharesAsOf: shares },
      accounts: { 'ZQ One': evenings, 'ZQ Two': evenings },
    }),
  );
  assert.match(html, /^<div role="status">/);
  return html.replace(/<[^>]*>/g, '').trim();
}

test('a page speaks of old data when nothing was missed', () => {
  assert.equal(said('2030-01-18T12:00', '2030-01-17'), '');
  // The close is in, and the evening is stored an hour later.
  assert.equal(said('2030-01-18T18:00', '2030-01-17'), '');
  // A long weekend has no trading days, whatever the calendar says.
  assert.equal(said('2030-01-22T12:00', friday), '');
  assert.equal(said('2030-01-22T12:00', friday, {}, []), '');
});

test('an evening is missed and no page says so', () => {
  const line = 'The last evening is of 2030-01-17; the last closed day was 2030-01-18.';
  assert.equal(said('2030-01-19T09:00', '2030-01-17'), line);
  assert.equal(said('2030-01-22T12:00', '2030-01-17'), line);
});

test('an account is behind, or never had its shares, and no page says so', () => {
  const now = '2030-01-22T18:00';
  assert.equal(said(now, tuesday, { 'ZQ One': '2030-01-16', 'ZQ Two': tuesday }), '');
  assert.equal(
    said(now, tuesday, { 'ZQ One': '2030-01-15' }),
    'ZQ One: shares as of 2030-01-15. ZQ Two: no shares yet.',
  );
});

test('the sample, whose one account is a little behind, has a line on every page', () => {
  const { market, freshness, portfolio } = sample;
  const html = renderToStaticMarkup(
    createElement(Notices, { now: market.now, freshness, accounts: portfolio.accounts }),
  );
  assert.equal(html, '<div role="status"></div>');
});
