import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { renderToStaticMarkup } from 'react-dom/server';
import { choose } from '../src/core/choice.ts';
import { features, show } from '../src/features/list.ts';
import type { Data, Feature } from '../src/features/types.ts';
import { cases, stock, unusual } from './unusual.ts';

async function draw(feature: Feature, all: Data) {
  const { holdings, portfolio, history } = choose(all.portfolio, [], feature.accounts);
  const sharesAsOf = Object.fromEntries(
    Object.entries(all.freshness.sharesAsOf).filter(([name]) => Object.hasOwn(portfolio.accounts, name)),
  );
  const data = { ...all, holdings, portfolio, history, freshness: { ...all.freshness, sharesAsOf } };
  const page = await show(feature, data, { symbol: stock });
  return renderToStaticMarkup(page)
    .replaceAll(/<[^>]*>/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();
}

test('missing data breaks a page or the order of the input changes its text', async (t) => {
  // Load the lazy pages in Node. Static rendering has no Next router and runs no effects.
  const hooks = registerHooks({
    resolve(name, context, next) {
      return next(name === 'next/link' || name === 'next/navigation' ? `${name}.js` : name, context);
    },
    load(url, context, next) {
      if (url.endsWith('/next/navigation.js'))
        return { shortCircuit: true, format: 'module', source: 'export function useRouter() { return {} }' };
      if (url.endsWith('.css')) return { shortCircuit: true, format: 'module', source: '' };
      if (!url.endsWith('.tsx')) return next(url, context);
      const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader: 'tsx', jsx: 'automatic' });
      return { shortCircuit: true, format: 'module', source: code };
    },
  });
  t.after(() => hooks.deregister());
  const before = new Map<string, string>();
  const faults = new Set<string>();
  for (const example of [undefined, ...cases]) {
    const all = await unusual(t, example);
    for (const feature of features) {
      const text = await draw(feature, all);
      const { name } = feature;
      const label = `${name} (${example?.name ?? 'original'})`;
      assert.ok(text, `${label}: no page text`);
      // This sentence contains the literal word. Still catch a stray undefined anywhere else.
      const sentence = 'Insufficient history or undefined comparison.';
      if (text.includes(sentence)) faults.add(`${name}: undefined comparison`);
      const invalid = text.replaceAll(sentence, '').match(/NaN|Infinity|undefined|\[object/);
      assert.ok(!invalid, `${label}: ${invalid?.[0]}`);
      if (!example) before.set(name, text);
      if (example?.sameText && text !== before.get(name)) faults.add(`${name}: ${example.name}`);
    }
  }
  // A fix must remove its entry too.
  assert.deepEqual(
    faults,
    new Set([
      'holdings: undefined comparison',
      'holding: undefined comparison',
      'holdings: reversed', // Account sections
      'performance: reversed', // Chart legend
      'transactions: reversed', // Purchases on the same day
      'about: reversed', // Chart legend
    ]),
  );
});
