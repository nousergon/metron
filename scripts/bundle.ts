/** Build the command and the web part that go into the Python wheel. */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');

function run(command: string, args: string[]): void {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (!existsSync(join(root, '.next', 'BUILD_ID'))) {
  run(process.execPath, [join(root, 'node_modules', 'next', 'dist', 'bin', 'next'), 'build']);
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
writeFileSync(join(dist, 'package.json'), '{"type":"module"}\n');

const result = await build({
  entryPoints: [join(root, 'src', 'main.ts')],
  outfile: join(dist, 'main.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: false,
  metafile: true,
  logLevel: 'warning',
});

cpSync(join(root, 'db'), join(dist, 'db'), { recursive: true });
cpSync(join(root, '.next', 'standalone'), join(dist, 'web'), { recursive: true });
mkdirSync(join(dist, 'web', '.next'), { recursive: true });
cpSync(join(root, '.next', 'static'), join(dist, 'web', '.next', 'static'), { recursive: true });
if (existsSync(join(root, 'public'))) cpSync(join(root, 'public'), join(dist, 'web', 'public'), { recursive: true });

function packageRoots(): Set<string> {
  const roots = new Set<string>();
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as {
    packages?: Record<string, { dev?: boolean }>;
  };
  for (const [key, value] of Object.entries(lock.packages ?? {})) {
    if (!key.startsWith('node_modules/') || value.dev) continue;
    const folder = join(root, key);
    if (existsSync(join(folder, 'package.json'))) roots.add(folder);
  }
  for (const input of Object.keys(result.metafile?.inputs ?? {})) {
    const parts = input.split(sep);
    const at = parts.lastIndexOf('node_modules');
    if (at < 0) continue;
    const nameParts = parts.slice(at + 1);
    const length = nameParts[0]?.startsWith('@') ? 2 : 1;
    const folder = join(root, ...parts.slice(0, at + 1 + length));
    if (existsSync(join(folder, 'package.json'))) roots.add(folder);
  }
  function walkNodeModules(path: string): void {
    if (!existsSync(path)) return;
    for (const child of readdirSync(path, { withFileTypes: true })) {
      if (!child.isDirectory()) continue;
      if (child.name.startsWith('@')) {
        for (const scoped of readdirSync(join(path, child.name), { withFileTypes: true })) {
          if (!scoped.isDirectory()) continue;
          const packageFolder = join(path, child.name, scoped.name);
          if (existsSync(join(packageFolder, 'package.json'))) roots.add(packageFolder);
          walkNodeModules(join(packageFolder, 'node_modules'));
        }
      } else {
        const packageFolder = join(path, child.name);
        if (existsSync(join(packageFolder, 'package.json'))) roots.add(packageFolder);
        walkNodeModules(join(packageFolder, 'node_modules'));
      }
    }
  }
  function walk(folder: string): void {
    if (!existsSync(folder)) return;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(folder, entry.name);
      if (entry.name === 'node_modules') walkNodeModules(path);
      else walk(path);
    }
  }
  walk(join(dist, 'web'));
  return roots;
}

function licenseFiles(folder: string): string[] {
  return readdirSync(folder).filter((name) => /^(licen[cs]e|copying|notice)(\.|$)/i.test(name));
}

function copyLicenses(): void {
  const target = join(dist, 'licenses');
  mkdirSync(join(target, 'metron'), { recursive: true });
  cpSync(join(root, 'LICENSE'), join(target, 'metron', 'LICENSE'));
  const used = new Map<string, string>();
  const notice: string[] = [];
  for (const folder of packageRoots()) {
    const meta = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as {
      name?: string;
      version?: string;
      license?: string;
    };
    const name = meta.name ?? basename(folder);
    const version = meta.version ?? '0';
    const key = used.get(name) === version || !used.has(name) ? name : `${name}-${version}`;
    used.set(name, version);
    const destination = join(target, key);
    mkdirSync(destination, { recursive: true });
    const files = licenseFiles(folder).filter((file) => statSync(join(folder, file)).isFile());
    for (const file of files) cpSync(join(folder, file), join(destination, file));
    if (files.length === 0) writeFileSync(join(destination, 'LICENSE'), `${meta.license ?? 'unknown'}\n`);
    notice.push(`${name}@${version}: ${meta.license ?? 'unknown'}`);
  }
  notice.sort();
  writeFileSync(join(target, 'NOTICE'), `${notice.join('\n')}\n`);
}

copyLicenses();

function removeMaps(folder: string): void {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) removeMaps(path);
    else if (entry.name.endsWith('.map')) rmSync(path, { force: true });
  }
}

removeMaps(dist);
