/** Build the command and the web part that go into the Python wheel. */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');

function run(command: string, args: string[]): void {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// A leftover BUILD_ID says nothing about the current sources.
rmSync(join(root, '.next'), { recursive: true, force: true });
run(process.execPath, [join(root, 'node_modules', 'next', 'dist', 'bin', 'next'), 'build']);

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

function clean(folder: string): void {
  if (!existsSync(folder)) return;
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'test' || entry.name === 'tests' || entry.name === 'answers') {
        rmSync(path, { recursive: true, force: true });
      } else {
        clean(path);
      }
    } else if (entry.name.endsWith('.map') || entry.name === '.env' || entry.name.startsWith('.env.')) {
      rmSync(path, { force: true });
    }
  }
}

clean(dist);

const LICENSE_FALLBACKS: Record<string, string> = {
  '@edge-runtime/cookies@6.0.0': 'node_modules/next/dist/compiled/edge-runtime/LICENSE',
  'client-only@0.0.1': 'node_modules/react/LICENSE',
  '@img/sharp-libvips-linux-x64@1.3.5': 'packaging/licenses/LGPL-3.0-or-later.txt',
  '@img/sharp-libvips-linuxmusl-x64@1.3.5': 'packaging/licenses/LGPL-3.0-or-later.txt',
};

function packageRoots(): Set<string> {
  const roots = new Set<string>();
  for (const input of Object.keys(result.metafile?.inputs ?? {})) {
    const parts = input.split(sep);
    const at = parts.lastIndexOf('node_modules');
    if (at < 0) continue;
    const nameParts = parts.slice(at + 1);
    const length = nameParts[0]?.startsWith('@') ? 2 : 1;
    const folder = join(root, ...parts.slice(0, at + 1 + length));
    if (existsSync(join(folder, 'package.json'))) roots.add(folder);
  }
  const web = join(dist, 'web');
  function walk(folder: string): void {
    if (!existsSync(folder)) return;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(folder, entry.name);
      const metaFile = join(path, 'package.json');
      if (existsSync(metaFile)) {
        try {
          const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as { name?: unknown };
          if (typeof meta.name === 'string' && meta.name) {
            const rel = relative(web, path);
            const source = join(root, rel);
            roots.add(existsSync(join(source, 'package.json')) ? source : path);
          }
        } catch {
          // A package.json that cannot be read is not a package root.
        }
      }
      walk(path);
    }
  }
  walk(web);
  return roots;
}

function licenseFiles(folder: string): string[] {
  return readdirSync(folder).filter((name) => /^(licen[cs]e|copying|notice|unlicense)([.-]|$)/i.test(name));
}

function copyLicenses(): void {
  const target = join(dist, 'licenses');
  mkdirSync(join(target, 'metron'), { recursive: true });
  cpSync(join(root, 'LICENSE'), join(target, 'metron', 'LICENSE'));
  const packages = new Map<string, { name: string; version: string; license: string; folders: string[] }>();
  for (const folder of packageRoots()) {
    const meta = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as {
      name?: unknown;
      version?: unknown;
      license?: unknown;
    };
    const name = typeof meta.name === 'string' && meta.name ? meta.name : basename(folder);
    const version = typeof meta.version === 'string' && meta.version ? meta.version : '0';
    const license = typeof meta.license === 'string' && meta.license ? meta.license : 'see LICENSE';
    const key = `${name}@${version}`;
    const existing = packages.get(key);
    if (existing) {
      existing.folders.push(folder);
    } else {
      packages.set(key, { name, version, license, folders: [folder] });
    }
  }
  const versions = new Map<string, Set<string>>();
  for (const pkg of packages.values()) {
    const seen = versions.get(pkg.name) ?? new Set<string>();
    seen.add(pkg.version);
    versions.set(pkg.name, seen);
  }
  const notice: string[] = [];
  for (const pkg of packages.values()) {
    const key = (versions.get(pkg.name)?.size ?? 0) > 1 ? `${pkg.name}-${pkg.version}` : pkg.name;
    const destination = join(target, key);
    mkdirSync(destination, { recursive: true });
    let copied = false;
    for (const folder of pkg.folders) {
      const files = licenseFiles(folder).filter((file) => statSync(join(folder, file)).isFile());
      for (const file of files) {
        const to = join(destination, file);
        if (!existsSync(to)) cpSync(join(folder, file), to, { dereference: true });
        copied = true;
      }
    }
    if (!copied) {
      const fallback = LICENSE_FALLBACKS[`${pkg.name}@${pkg.version}`];
      const file = fallback ? join(root, fallback) : '';
      if (file && existsSync(file)) {
        cpSync(file, join(destination, 'LICENSE'), { dereference: true });
        copied = true;
      }
    }
    if (!copied) throw new Error(`no license file for ${pkg.name}@${pkg.version}`);
    notice.push(`${pkg.name}@${pkg.version}: ${pkg.license}`);
  }
  notice.sort();
  writeFileSync(join(target, 'NOTICE'), `${notice.join('\n')}\n`);
}

copyLicenses();
