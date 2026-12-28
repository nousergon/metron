import { open } from './store/db.ts';
import { takeIn } from './store/take-in.ts';
import { upgrade } from './store/upgrade.ts';

async function readStdin(): Promise<string> {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += typeof chunk === 'string' ? chunk : String(chunk);
  return input;
}

async function run(): Promise<void> {
  if (process.argv.length !== 3 || process.argv[2] !== 'take-in') {
    throw new Error('Usage: node src/main.ts take-in');
  }
  const url = process.env.METRON_DATABASE_URL;
  if (!url) throw new Error('METRON_DATABASE_URL is missing');
  const db = await open(url);
  try {
    const { unknown } = await upgrade(db);
    if (unknown.length) throw new Error('Database has a newer step');
    const input = await readStdin();
    if (!input.trim()) throw new Error('No input');
    const counts = await takeIn(db, input);
    console.log(JSON.stringify(counts));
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
