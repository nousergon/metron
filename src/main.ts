import { arrayBuffer } from 'node:stream/consumers';
import { open } from './store/db.ts';
import { TakeInError, takeIn } from './store/take-in.ts';
import { upgrade } from './store/upgrade.ts';

let at = 'arguments';
try {
  if (process.argv.length !== 3 || process.argv[2] !== 'take-in') throw new Error();
  at = 'database connection';
  const url = process.env.METRON_DATABASE_URL;
  if (!url) throw new Error();
  const db = await open(url);
  let counts: Awaited<ReturnType<typeof takeIn>>;
  try {
    at = 'database upgrade';
    if ((await upgrade(db)).unknown.length) throw new Error();
    at = 'standard input';
    const input = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await arrayBuffer(process.stdin));
    at = 'import';
    counts = await takeIn(db, input);
  } finally {
    await db.end();
  }
  console.log(JSON.stringify(counts));
} catch (error) {
  console.error(error instanceof TakeInError ? error.message : `Error: take-in ${at}`);
  process.exitCode = 1;
}
