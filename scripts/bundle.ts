import { cp, glob, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { build } from 'esbuild';

const root = 'packaging/metron';
for (const folder of ['command', 'db', 'web', 'licenses']) {
  await rm(join(root, folder), { recursive: true, force: true });
}

const { metafile } = await build({
  entryPoints: ['src/main.ts'],
  outfile: join(root, 'command/bin/main.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  // pg's optional native client, and the pages, which a feature loads only for the web.
  external: ['pg-native', '*.tsx'],
  metafile: true,
});
await cp('db', join(root, 'db'), { recursive: true });

// next.config.ts disables image optimization. The trace can still include its native packages.
const standalone = '.next/standalone';
const web = join(root, 'web');
function include(path: string) {
  return !/\.(map|node)$|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(tests?|__tests__|answers|\.env[^/]*)$/.test(path);
}
await cp(standalone, web, {
  recursive: true,
  filter: (path) =>
    include(path) &&
    !/^node_modules\/(sharp|@img|@next\/safe-image-optimization[^/]*)$/.test(relative(standalone, path)),
});
await cp('.next/static', join(web, '.next/static'), { recursive: true, filter: include });

/** The text under the heading "License", up to the next heading. Only the name of a licence is no text. */
function licenceIn(readme: string) {
  const part = readme.split(/^#+ *licen[cs]e *$|^licen[cs]e *\n-+$/im)[1]?.split(/^#+ |^.+\n[-=]{3,}$/m)[0];
  return part && /warrant/i.test(part) ? `${part.trim()}\n` : undefined;
}

// The standalone trace and esbuild both omit licence files. Include Next's vendored packages too.
const packages = new Set(['scheduler']);
for (const input of Object.keys(metafile.inputs)) {
  const name = input.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1];
  if (name) packages.add(name);
}
for await (const file of glob('**/package.json', { cwd: join(web, 'node_modules') })) packages.add(dirname(file));
for await (const file of glob('next/dist/compiled/**/LICENSE*', { cwd: 'node_modules' })) packages.add(dirname(file));
for (const name of packages) {
  const source = join('node_modules', name);
  const output = join(root, 'licenses', name);
  await mkdir(output, { recursive: true });
  const files = (await readdir(source)).filter((file) => /^(licen[cs]e|copying|notice)\b/i.test(file));
  if (files.length) {
    for (const file of files) await cp(join(source, file), join(output, file));
    continue;
  }
  const { license } = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const text = await readFile(join(source, 'README.md'), 'utf8').then(licenceIn, () => undefined);
  if (text) {
    await writeFile(join(output, 'LICENSE'), text);
  } else if (license === 'Unlicense') {
    await writeFile(join(output, 'LICENSE'), `${name} is in the public domain: https://unlicense.org\n`);
  } else {
    // These declare MIT but omit its text. Each takes it from a package of the same author.
    const owner = {
      'client-only': 'react/LICENSE',
      'next/dist/compiled/@edge-runtime/cookies': 'next/license.md',
      '@nodable/entities': 'fast-xml-parser/LICENSE',
    }[name];
    if (license !== 'MIT' || !owner) throw new Error(`Missing licence of ${name}`);
    await cp(join('node_modules', owner), join(output, 'LICENSE'));
  }
}
