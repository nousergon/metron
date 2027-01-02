import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { boundaries } from '../scripts/boundaries.ts';

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'boundaries-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(file: string, text: string) {
    const path = join(root, 'src', file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  write('features/list.ts', "export const features = [{name:'one'}, {name:'two'}];");
  write('features/one/feature.ts', "export const page = () => import('./page.tsx');");
  write('features/two/feature.ts', "import type { Feature } from '../types.ts';");
  return { root, write };
}

test('a feature cannot load another feature’s page', async (t) => {
  const { root, write } = project(t);
  write('features/one/page.tsx', "const other = import('../two/page.tsx');");
  const errors = await boundaries(root);
  assert.equal(errors.length, 1);
  assert.match(errors.join(), /cannot import ..\/two\/page/);
});

test('shared code and calculations cannot depend on features or the app', async (t) => {
  const { root, write } = project(t);
  for (const folder of ['core', 'data', 'parts', 'risk', 'new-calculation']) {
    write(`${folder}/a.ts`, "import type { X } from '../features/one/feature.ts';");
    write(`${folder}/b.tsx`, "export { default } from '../../app/page.tsx';");
  }
  assert.equal((await boundaries(root)).length, 10);
  write('main.ts', "import { features } from './features/list.ts';");
  assert.equal((await boundaries(root)).length, 10);
  write('main.ts', "import page from './features/one/page.tsx';");
  assert.equal((await boundaries(root)).length, 11);
});

test('an unlisted feature folder fails the check', async (t) => {
  const { root, write } = project(t);
  write('features/three/feature.ts', '');
  assert.deepEqual(await boundaries(root), ['three is missing from features/list.ts']);
});
