import { execFileSync } from 'node:child_process';
import { cpSync, globSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { build } from 'esbuild';

const root = 'packaging/metron';
const web = join(root, 'web');
const licenses = join(root, 'licenses');
for (const folder of ['command', 'db', 'web', 'licenses']) {
  rmSync(join(root, folder), { recursive: true, force: true });
}
// setuptools keeps files from earlier builds even when Next changes chunk names.
rmSync('build/lib/metron', { recursive: true, force: true });

const { metafile } = await build({
  entryPoints: ['src/main.ts'],
  outfile: join(root, 'command/bin/main.mjs'),
  platform: 'node',
  target: 'node24',
  format: 'esm',
  bundle: true,
  metafile: true,
  // pg uses CommonJS to load Node built-ins.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
cpSync('db', join(root, 'db'), { recursive: true });

const packages = new Set<string>();
function recordPackage(file: string) {
  const folder = file.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0];
  if (folder && !basename(folder).startsWith('@')) packages.add(folder);
}
for (const file of Object.keys(metafile.inputs)) recordPackage(file);

const standalone = '.next/standalone/';
function include(path: string) {
  if (basename(path).startsWith('.env')) return false;
  // The sample uses no image optimizer. Its native binaries are platform-specific.
  if (/\/node_modules\/(sharp|@img)$/.test(path)) return false;
  if (/\.(map|test\.js|spec\.js)$/.test(path) || /^(test|tests|__tests__)$/.test(basename(path))) return false;
  if (path.startsWith(standalone)) recordPackage(path.slice(standalone.length));
  return true;
}
cpSync('.next/standalone', web, { recursive: true, filter: include });
cpSync('.next/static', join(web, '.next/static'), { recursive: true, filter: include });

for (const folder of packages) {
  const destination = join(licenses, folder.slice('node_modules/'.length));
  mkdirSync(destination, { recursive: true });
  const files = readdirSync(folder).filter((name) => /^(licen[cs]e|notice|copying)\b/i.test(name));
  if (files.length) {
    for (const file of files) cpSync(join(folder, file), join(destination, file));
  } else if (folder === 'node_modules/client-only') {
    // React's marker package declares MIT but ships no text.
    cpSync('node_modules/react/LICENSE', join(destination, 'LICENSE'));
  } else {
    const license = readFileSync(join(folder, 'README.md'), 'utf8')
      .split(/^## license\s*$/im)[1]
      ?.trim();
    if (!license) throw new Error(`Missing license for ${folder}`);
    writeFileSync(join(destination, 'LICENSE'), license);
  }
}
for (const file of globSync('next/dist/compiled/**/LICENSE*', { cwd: 'node_modules' })) {
  cpSync(join('node_modules', file), join(licenses, file));
}

writeFileSync('packaging/version', `0.0.${execFileSync('git', ['rev-list', '--count', 'HEAD'], { encoding: 'utf8' })}`);
