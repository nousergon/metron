/**
 * Refuses text that looks private: this repository is public. Everything invented can be recognised: invented symbols
 * start with `ZQ`, and invented dates are in 2028 or later. What it finds is never printed, only where and which rule.
 *
 * Without arguments it reads the repository's files and this branch's commit messages. `--text FILE` reads one text.
 */
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const CURRENCIES = 'USD SEK EUR GBP NOK DKK CHF JPY CAD AUD NZD HKD SGD CNY INR KRW BRL MXN ZAR PLN'.split(' ');
const FUNDS = 'SPY QQQ DIA ONEQ IWM XLK XLF XLV XLY XLP XLE XLI XLB XLU XLRE XLC MTUM QUAL USMV VLUE SIZE'.split(' ');
const ALLOWED_WORDS = new Set([...CURRENCIES, ...FUNDS]);

const LOCK_FILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|[^/]*\.lock)$/;
/** Hexadecimal with at least one letter, so that a long number is not taken for a hash. */
const HASH = /\b(?=\d*[a-f])[0-9a-f]{32,}\b/gi;
/** A dot that starts the decimals of a number such as `0.5` or `.5`, unlike the one in `no.5`. */
const POINT = '(?<![A-Za-z.])\\.';
/** Seven digits or more that don't follow a decimal point. */
const ACCOUNT = new RegExp(`(?<!\\d|${POINT})\\d{7}`);

const SIGN = `(?:\\$(?!\\{)|(?<![A-Za-z])(?:${CURRENCIES.join('|')})(?![A-Za-z]))`;
/** With or without separators between the thousands. More than two digits after a comma are not decimals. */
const NUMBER = '([1-9]\\d{0,2}(?:[,._ \\u00a0\\u202f]\\d{3})+(?!\\d)|\\d+)';
const AMOUNTS = [
  new RegExp(`${SIGN}\\s*[-+−]?${NUMBER}`, 'g'),
  new RegExp(`(?<!\\d|${POINT})${NUMBER}(?:\\.\\d+|,\\d{1,2}(?!\\d))?\\s*${SIGN}`, 'g'),
];

const DAY = '(?:3[01]|[12]\\d|0?[1-9])';
const MONTH = '(?:1[0-2]|0?[1-9])';
const NAMES = 'Jan(?:uary)? Feb(?:ruary)? Mar(?:ch)? Apr(?:il)? May June? July? Aug(?:ust)?'.split(' ');
const LATE_NAMES = 'Sep(?:t(?:ember)?)? Oct(?:ober)? Nov(?:ember)? Dec(?:ember)?'.split(' ');
const MONTH_NAME = `(?<![A-Za-z])(?:${[...NAMES, ...LATE_NAMES].join('|')})(?![A-Za-z])\\.?`;
const NAMED_DAY = `${DAY}(?:st|nd|rd|th)?`;
/** The year first, the year last with day and month in either order, and the month by its name. */
const DATES = [
  `(?<!\\d)(?<year>\\d{4})([-/.])${MONTH}\\2${DAY}(?!\\d)`,
  `(?<!\\d)(?<year>\\d{4})[- ]+${MONTH_NAME}[- ]*${NAMED_DAY}(?!\\d)`,
  `(?<!\\d)${DAY}([-/.])${DAY}\\1(?<year>\\d{4})(?!\\d)`,
  `(?<!\\d)${NAMED_DAY}[- ]+${MONTH_NAME},?[- ]*(?<year>\\d{4})(?!\\d)`,
  `${MONTH_NAME}[- ]*${NAMED_DAY}(?!\\d),?[- ]+(?<year>\\d{4})(?!\\d)`,
].map((date) => new RegExp(date, 'gi'));
const WORD = /(?<![A-Za-z0-9])[A-Z]{2,6}(?![A-Za-z0-9])/g;

export type Finding = { line: number; rule: string };

/** What looks private in `text`. `path` is the file's place in the repository, and empty for any other text. */
export function privateText(text: string, path = ''): Finding[] {
  const answer = path.startsWith('test/answers/');
  const dated = /^(src|app|test)\//.test(path);
  const rules: [string, (line: string) => boolean][] = [
    ['account-like number', (line) => !LOCK_FILE.test(path) && ACCOUNT.test(line.replace(HASH, ' '))],
    [
      'amount of money',
      (line) => !answer && AMOUNTS.some((amount) => [...line.matchAll(amount)].some(([, n = '']) => atLeast100(n))),
    ],
    [
      'date before 2028',
      (line) =>
        dated && DATES.some((date) => [...line.matchAll(date)].some((found) => Number(found.groups?.year) < 2028)),
    ],
    [
      'symbol that does not start with ZQ',
      (line) => answer && (line.match(WORD) ?? []).some((word) => !word.startsWith('ZQ') && !ALLOWED_WORDS.has(word)),
    ],
  ];
  return text
    .split('\n')
    .flatMap((line, index) => rules.filter(([, found]) => found(line)).map(([rule]) => ({ line: index + 1, rule })));
}

function atLeast100(number: string): boolean {
  return Number(number.replace(/\D/g, '')) >= 100;
}

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 2 ** 28, stdio: ['ignore', 'pipe', 'ignore'] });
}

/** A line to print for each finding. */
function report(name: string, text: string, path?: string): string[] {
  return privateText(text, path).map(({ line, rule }) => `${name}:${line}: ${rule}`);
}

function files(): string[] {
  const paths = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0');
  return [...new Set(paths)].flatMap((path) => {
    const stats = path ? lstatSync(path, { throwIfNoEntry: false }) : undefined;
    // Of a link git keeps where it points. A tracked file may be deleted, and a folder is another repository.
    if (stats?.isSymbolicLink()) return report(path, readlinkSync(path), path);
    return stats?.isFile() ? report(path, readFileSync(path, 'utf8'), path) : [];
  });
}

function messages(): string[] {
  try {
    git('rev-parse', '--verify', '--quiet', 'origin/main');
  } catch {
    console.log('No origin/main: skipped the commit messages.');
    return [];
  }
  const parts = git('log', '-z', '--format=%h%n%B', 'origin/main..HEAD').split('\0');
  return parts.filter(Boolean).flatMap((part) => {
    const end = part.indexOf('\n');
    return report(`message of commit ${part.slice(0, end)}`, part.slice(end + 1));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { text: { type: 'string' } } });
  let found: string[];
  if (values.text === undefined) {
    process.chdir(git('rev-parse', '--show-toplevel').trim());
    found = [...files(), ...messages()];
  } else {
    found = report(values.text, readFileSync(values.text, 'utf8'));
  }
  for (const one of found) console.error(one);
  if (found.length > 0) process.exitCode = 1;
}
