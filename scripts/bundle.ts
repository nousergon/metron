/** Stage the command and Next.js standalone output for the wheel backend. */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { build } from 'esbuild';

const root = join(import.meta.dirname, '..');
const next = join(root, '.next');
const staging = join(root, 'local', 'wheel');
const web = join(staging, 'web');
const licenses = join(staging, 'licenses');
const compiled = join('node_modules', 'next', 'dist', 'compiled');

function include(path: string) {
  return (
    !path.split(sep).some((name) => /^(?:\.env(?:\.|$)|(?:test|tests|answers)$)/.test(name)) && !path.endsWith('.map')
  );
}

function walk(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

function copyLicense(file: string, folder = relative(root, dirname(file))) {
  const target = join(licenses, folder);
  mkdirSync(target, { recursive: true });
  cpSync(file, join(target, relative(dirname(file), file)), { dereference: true });
}

function isLicense(file: string) {
  return /(?:^|[/\\])(?:licen[cs]e|copying|notice|unlicense)([.-]|$)/i.test(file);
}

function packageLicense(folder: string) {
  const files = readdirSync(join(root, folder)).filter(
    (name) => isLicense(name) && statSync(join(root, folder, name)).isFile(),
  );
  // These distributions omit their own file; use the full text from their upstream package.
  const upstream: Record<string, string> = {
    [join('node_modules', 'client-only')]: join('node_modules', 'react', 'LICENSE'),
    [join(compiled, '@edge-runtime', 'cookies')]: join(compiled, 'edge-runtime', 'LICENSE'),
  };
  if (files.length) {
    for (const name of files) copyLicense(join(root, folder, name));
  } else if (upstream[folder]) {
    copyLicense(join(root, upstream[folder]), folder);
  } else {
    throw new Error(`Missing licence for ${folder}`);
  }
}

rmSync(staging, { recursive: true, force: true });
// Refuse a local environment file before Next can inline any of its values into the build.
if (readdirSync(root).some((name) => name === '.env' || name.startsWith('.env.'))) {
  throw new Error('Move local environment files out of the build directory before bundling');
}
rmSync(next, { recursive: true, force: true });
execFileSync(process.execPath, [join(root, 'node_modules', 'next', 'dist', 'bin', 'next'), 'build'], {
  cwd: root,
  stdio: 'inherit',
});

const { metafile } = await build({
  absWorkingDir: root,
  entryPoints: ['src/main.ts'],
  outfile: join(staging, 'main.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  // Next's vendored HTML parser is CommonJS and uses __dirname at module load.
  define: { __dirname: 'import.meta.dirname' },
  metafile: true,
});

const packages = new Set<string>();
for (const input of Object.keys(metafile.inputs)) {
  let folder = dirname(input);
  while (folder !== '.' && !existsSync(join(root, folder, 'package.json'))) folder = dirname(folder);
  if (folder.split(sep).includes('node_modules')) packages.add(folder);
}

cpSync(join(next, 'standalone'), web, { recursive: true, dereference: true, filter: include });
cpSync(join(next, 'static'), join(web, '.next', 'static'), { recursive: true, filter: include });
cpSync(join(root, 'db'), join(staging, 'db'), { recursive: true, filter: include });
const publicFiles = join(root, 'public');
if (existsSync(publicFiles)) cpSync(publicFiles, join(web, 'public'), { recursive: true, filter: include });

for (const path of walk(join(web, 'node_modules'))) {
  if (/\.(?:node|so(?:\.\d+)*|dylib|dll)$/.test(path))
    throw new Error('The wheel must not include native Node libraries');
  if (path.endsWith(`${sep}package.json`)) packages.add(relative(web, dirname(path)));
}
for (const folder of packages) packageLicense(folder);
// Include Next's vendored notices as well: some of this code is inlined in the browser
// and server chunks rather than traced as separate package directories.
for (const file of walk(join(root, compiled)).filter(isLicense)) copyLicense(file);
writeFileSync(join(staging, '.complete'), '');
