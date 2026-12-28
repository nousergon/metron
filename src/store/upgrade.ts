import { readdir, readFile } from 'node:fs/promises';
import type { Db } from './db.ts';

async function folder(): Promise<URL> {
  for (const candidate of [new URL('../../db/', import.meta.url), new URL('./db/', import.meta.url)]) {
    try {
      await readdir(candidate);
      return candidate;
    } catch {}
  }
  return new URL('../../db/', import.meta.url);
}

/** Return any steps from a newer release and leave that database alone. */
export async function upgrade(db: Db) {
  const dbFolder = await folder();
  const steps = (await readdir(dbFolder)).filter((name) => /^\d+-.*\.sql$/.test(name)).sort();
  let step = 'step';
  try {
    await db.query('begin');
    await db.query("select pg_advisory_xact_lock(hashtext('metron.upgrade'))");
    await db.query('create table if not exists step (name text primary key)');
    const { rows } = await db.query<{ name: string }>('select name from step order by name');
    const done = rows.map((row) => row.name);
    const unknown = done.filter((name) => !steps.includes(name));
    if (unknown.length === 0) {
      for (const name of steps) {
        if (done.includes(name)) continue;
        step = name;
        const sql = await readFile(new URL(name, dbFolder), 'utf8');
        // PGlite takes one statement per query. End each on its own line.
        for (const statement of sql.split(/;[ \t]*$/m)) {
          if (statement.trim()) await db.query(statement);
        }
        await db.query('insert into step (name) values ($1)', [name]);
      }
    }
    await db.query('commit');
    return { unknown };
  } catch (error) {
    await db.query('rollback').catch(() => {});
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : 'unknown';
    throw Object.assign(new Error(`Upgrade failed at ${step} (${code})`), { code, step });
  }
}
