import { type Db, open } from './store/db.ts';
import { takeIn } from './store/take-in.ts';
import { upgrade } from './store/upgrade.ts';

export async function runTakeIn(db: Db, stdin: AsyncIterable<string>): Promise<void> {
  const { unknown } = await upgrade(db);
  if (unknown.length) throw new Error('Database has a newer step');
  let input = '';
  for await (const chunk of stdin) input += chunk;
  const counts = await takeIn(db, input);
  console.log(JSON.stringify(counts));
}

async function run(): Promise<void> {
  if (process.argv.length !== 3 || process.argv[2] !== 'take-in') {
    throw new Error('Usage: node src/main.ts take-in');
  }
  const url = process.env.METRON_DATABASE_URL;
  if (!url) throw new Error('METRON_DATABASE_URL is missing');
  const db = await open(url);
  try {
    await runTakeIn(db, process.stdin.setEncoding('utf8'));
  } finally {
    await db.end();
  }
}

if (import.meta.main) {
  try {
    await run();
  } catch {
    console.error('Take-in failed');
    process.exitCode = 1;
  }
}
