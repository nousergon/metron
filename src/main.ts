import { resourceUsage } from 'node:process';
import { arrayBuffer } from 'node:stream/consumers';
import { EveningJobError, recordEvening } from './jobs/evening.ts';
import { FilesError, writeFiles } from './jobs/files.ts';
import { failed, sync } from './jobs/sync.ts';
import { open } from './store/db.ts';
import { TakeInError, takeIn } from './store/take-in.ts';
import { upgrade } from './store/upgrade.ts';

const [, , verb, option, folder] = process.argv;
const command = verb === 'evening' || verb === 'files' || verb === 'sync' ? verb : 'take-in';
const started = performance.now();
let at = 'arguments';
try {
  if (command === 'evening' || command === 'files') {
    const expected = command === 'evening' ? '--market' : '--folder';
    if (process.argv.length !== 5 || option !== expected || !folder) throw new Error();
  } else if (process.argv.length !== 3 || verb !== command) throw new Error();
  at = 'database connection';
  const url = process.env.METRON_DATABASE_URL;
  if (!url) throw new Error();
  const db = await open(url);
  let counts: Record<string, number> | Awaited<ReturnType<typeof sync>>;
  try {
    at = 'database upgrade';
    if ((await upgrade(db)).unknown.length) throw new Error();
    if (command === 'evening' && folder) {
      counts = await recordEvening(db, folder);
    } else if (command === 'files' && folder) {
      counts = await writeFiles(db, folder);
    } else if (command === 'sync') {
      counts = await sync(db, process.env);
      if (counts.failure) process.exitCode = 1;
    } else {
      at = 'standard input';
      const input = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await arrayBuffer(process.stdin));
      at = 'import';
      counts = await takeIn(db, input);
    }
    at = 'database close';
  } finally {
    await db.end();
  }
  console.log(
    JSON.stringify(
      command === 'evening'
        ? { ...counts, milliseconds: Math.round(performance.now() - started), peakMb: resourceUsage().maxRSS / 1024 }
        : counts,
    ),
  );
} catch (error) {
  if (command === 'sync') console.log(JSON.stringify(failed(at)));
  else {
    console.error(
      error instanceof TakeInError || error instanceof EveningJobError || error instanceof FilesError
        ? error.message
        : `Error: ${command} ${at}`,
    );
  }
  process.exitCode = 1;
}
