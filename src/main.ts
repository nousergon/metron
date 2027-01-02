import { resourceUsage } from 'node:process';
import { arrayBuffer } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { SnapshotError, source } from './data/source.ts';
import { features } from './features/list.ts';
import { EveningJobError, recordEvening } from './jobs/evening.ts';
import { figures } from './jobs/figures.ts';
import { FilesError, writeFiles } from './jobs/files.ts';
import { failed, sync } from './jobs/sync.ts';
import { open } from './store/db.ts';
import { load } from './store/portfolio.ts';
import { TakeInError, takeIn } from './store/take-in.ts';
import { upgrade } from './store/upgrade.ts';

const needs = { evening: 'market', figures: 'market,portfolio', files: 'folder', sync: '', 'take-in': '' };
const verb = process.argv[2] ?? '';
const command = Object.hasOwn(needs, verb) ? (verb as keyof typeof needs) : 'take-in';
const started = performance.now();
let at = 'arguments';
try {
  const { positionals, tokens, values } = parseArgs({
    allowPositionals: true,
    options: { folder: { type: 'string' }, market: { type: 'string' }, portfolio: { type: 'string' } },
    tokens: true,
  });
  // Each option once, and none that is empty or of another command.
  const given = tokens.flatMap((one) => (one.kind === 'option' ? [one.name] : []));
  const { folder = '', market = '', portfolio = '' } = values;
  if (positionals.join() !== command || given.sort().join() !== needs[command]) throw new Error();
  if (Object.values(values).includes('')) throw new Error();
  at = 'database connection';
  const url = process.env.METRON_DATABASE_URL;
  if (!url) throw new Error();
  const db = await open(url);
  let lines: object[];
  try {
    if (command === 'figures') {
      at = 'reading the portfolio';
      const stored = await load(db, portfolio);
      at = 'reading the market';
      const data = await source(stored, { market });
      at = 'calculating';
      lines = await figures(features, portfolio, data);
    } else {
      at = 'database upgrade';
      if ((await upgrade(db)).unknown.length) throw new Error();
      if (command === 'evening') {
        const counts = await recordEvening(db, market);
        const milliseconds = Math.round(performance.now() - started);
        lines = [{ ...counts, milliseconds, peakMb: resourceUsage().maxRSS / 1024 }];
      } else if (command === 'files') {
        lines = [await writeFiles(db, folder)];
      } else if (command === 'sync') {
        const counts = await sync(db, process.env);
        if (counts.failure) process.exitCode = 1;
        lines = [counts];
      } else {
        at = 'standard input';
        const input = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
          await arrayBuffer(process.stdin),
        );
        at = 'import';
        lines = [await takeIn(db, input)];
      }
    }
    at = 'database close';
  } finally {
    await db.end();
  }
  console.log(lines.map((line) => JSON.stringify(line)).join('\n'));
  if (command === 'figures') {
    const unknown = lines.filter((line) => 'value' in line && line.value === null).length;
    console.error(JSON.stringify({ figures: lines.length, unknown }));
  }
} catch (error) {
  if (command === 'sync') console.log(JSON.stringify(failed(at)));
  else {
    const named = [TakeInError, EveningJobError, FilesError, SnapshotError].some((kind) => error instanceof kind);
    console.error(named ? (error as Error).message : `Error: ${command} ${at}`);
  }
  process.exitCode = 1;
}
