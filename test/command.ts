import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Runs a command that only reads, by the real entry point. Only the connection is another one: a database in memory that
 * has taken in the lines and then refuses whatever writes.
 */
export function reading(command: string, input: readonly object[]) {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const source = `import { PGlite } from ${JSON.stringify(import.meta.resolve('@electric-sql/pglite'))};
    import { takeIn } from ${url('../src/store/take-in.ts')};
    import { upgrade } from ${url('../src/store/upgrade.ts')};
    import { parsers } from ${url('../src/store/db.ts?real')};
    export async function open() {
      const db = new PGlite({ parsers });
      await upgrade(db);
      for (const line of ${JSON.stringify(input.map((one) => JSON.stringify(one)))}) await takeIn(db, line);
      await db.exec('set default_transaction_read_only = on');
      return { query: db.query.bind(db), end: () => db.close() };
    }`;
  const hook = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      if (url === ${url('../src/store/db.ts')}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} };
      return next(url, context);
    } });`;
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  return (...options: string[]) => {
    const args = ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, entry, command, ...options];
    const env = { ...process.env, METRON_DATABASE_URL: 'ZQTEST' };
    const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8', env });
    return { status, stdout, stderr };
  };
}
