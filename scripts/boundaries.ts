import { readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isStringTextContainingNode } from 'typescript/ast';
import { API } from 'typescript/sync';

export async function boundaries(root: string): Promise<string[]> {
  const src = resolve(root, 'src');
  const features = join(src, 'features');
  const list: typeof import('../src/features/list.ts') = await import(pathToFileURL(join(features, 'list.ts')).href);
  const names = new Set(list.features.map((one) => one.name));
  const errors: string[] = [];
  for (const entry of readdirSync(features, { withFileTypes: true })) {
    if (entry.isDirectory() && !names.has(entry.name)) errors.push(`${entry.name} is missing from features/list.ts`);
  }

  using api = new API();
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file)) continue;
    const path = join(src, file);
    const [folder, feature] = file.split(sep);
    using parsed = api.createSourceFileFromFile(path);
    for (const node of parsed.sourceFile.imports) {
      if (!isStringTextContainingNode(node) || !node.text.startsWith('.')) continue;
      const target = resolve(dirname(path), node.text);
      const [top, area, name] = relative(root, target).split(sep);
      const toFeatures = top === 'src' && area === 'features';
      const forbidden =
        folder === 'features'
          ? feature && names.has(feature) && toFeatures && name && names.has(name) && name !== feature
          : // The command line, like the app, hands the features to what it runs.
            (toFeatures && !(file === 'main.ts' && name === 'list.ts')) || top === 'app';
      if (forbidden) errors.push(`${file} cannot import ${node.text}`);
    }
  }
  return errors;
}

if (import.meta.main) {
  for (const error of await boundaries(process.cwd())) {
    console.error(error);
    process.exitCode = 1;
  }
}
