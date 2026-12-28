/** The bad examples are made from parts while the tests run, so that this file passes the check itself. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { privateText } from '../scripts/private-text.ts';

const SCRIPT = fileURLToPath(new URL('../scripts/private-text.ts', import.meta.url));
const ANSWER = 'test/answers/lots.json';
const account = '1234'.repeat(2);
const amount = ['1', '250'].join(',');
const date = (year: number) => [year, '03', '15'].join('-');
const symbol = ['AB', 'CD'].join('');

const rules = (text: string, path?: string) => privateText(text, path).map(({ rule }) => rule);

test('an account number gets in', () => {
  for (const text of [account, `U${account.slice(1)}`, `id ${account}.`]) {
    assert.deepEqual(rules(text), ['account-like number'], text.slice(0, 1));
  }
});

test('the decimals of a long fraction are refused as an account number', () => {
  for (const text of [`0.${account}`, `.${account}`, `(.${account})`]) assert.deepEqual(rules(text), []);
  assert.deepEqual(rules(`no.${account}`), ['account-like number']);
});

test('a lock file is refused for its numbers', () => {
  assert.deepEqual(rules(account, 'package-lock.json'), []);
});

test('a hash is refused as an account number, or a long number passes as a hash', () => {
  assert.deepEqual(rules(`sha ${account}${'ab'.repeat(16)}`), []);
  assert.deepEqual(rules('12'.repeat(16)), ['account-like number']);
});

test('an amount of money gets in', () => {
  const dollar = '$';
  const texts = [
    `${dollar}${amount}`,
    `${dollar} ${100}`,
    `USD ${100}`,
    `${amount}.50 SEK`,
    `${100}${dollar}`,
    `SEK 12 ${500}`,
    `${dollar}  ${100}`,
    `USD \t ${100}`,
    `${100}  USD`,
  ];
  for (const [index, text] of texts.entries()) assert.deepEqual(rules(text), ['amount of money'], `example ${index}`);
});

test('a small number or a template is refused as money', () => {
  const dollar = '$';
  assert.deepEqual(rules(`${dollar}99.50, USD 0.${500}, ${200} ${dollar}{total}`), []);
  assert.deepEqual(rules(`.${100} USD, USD .${100}`), []);
});

test('an amount in its own field of a comma-separated line gets in', () => {
  for (const number of [['1500', '00'].join('.'), '15'.padEnd(4, '0')]) {
    const text = ['ZQAA', '2', `${number} USD`].join(',');
    assert.deepEqual(rules(text), ['amount of money'], `${number.length} long`);
  }
});

test('an answer is refused for its money', () => {
  assert.deepEqual(rules(`USD ${amount}`, ANSWER), []);
});

test('a real date gets in', () => {
  for (const path of ['src/core/a.ts', 'app/page.tsx', ANSWER]) {
    assert.deepEqual(rules(date(2027), path), ['date before 2028'], path);
  }
});

test('a real date gets in when written another way', () => {
  const written = (year: number) => [
    [year, '03', '15'].join('.'),
    [year, 3, 5].join('/'),
    ['03', '15', year].join('/'),
    ['15', '03', year].join('.'),
    `March 15, ${year}`,
    `15th Mar ${year}`,
    ['15', 'Mar', year].join('-'),
  ];
  for (const [index, text] of written(2027).entries()) {
    assert.deepEqual(rules(text, 'src/core/a.ts'), ['date before 2028'], `example ${index}`);
  }
  for (const text of written(2028)) assert.deepEqual(rules(text, 'src/core/a.ts'), []);
});

test('a date with the year first and the month by name gets in', () => {
  const written = (year: number) => [[year, 'March', 15].join(' '), [year, 'Mar', 15].join('-')];
  for (const [index, text] of written(2027).entries()) {
    assert.deepEqual(rules(text, 'src/core/a.ts'), ['date before 2028'], `example ${index}`);
  }
  for (const text of written(2028)) assert.deepEqual(rules(text, 'src/core/a.ts'), []);
});

test('an invented date, or one outside the code, is refused', () => {
  assert.deepEqual(rules(date(2028), 'src/core/a.ts'), []);
  assert.deepEqual(rules(date(2027), 'README.md'), []);
});

test('a real symbol gets into an answer', () => {
  for (const text of [`"${symbol}"`, `{ "${symbol}": 1 }`]) {
    assert.deepEqual(rules(text, ANSWER), ['symbol that does not start with ZQ']);
  }
});

test('an invented symbol, a currency, a public fund or a word outside the answers is refused', () => {
  assert.deepEqual(rules('["ZQAB", "USD", "SEK", "SPY", "XLRE", "SIZE"]', ANSWER), []);
  assert.deepEqual(rules(symbol, 'src/core/a.ts'), []);
});

/** Runs the script in a new repository that holds `files`, after `prepare`. */
function run(files: Record<string, string>, args: string[] = [], prepare: string[][] = []) {
  const folder = mkdtempSync(join(tmpdir(), 'private-text-'));
  // A git hook's variables would point git at the real repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const git = (...command: string[]) => {
    const settings = ['-c', 'user.name=a', '-c', 'user.email=a@example.com', '-c', 'commit.gpgsign=false'];
    assert.equal(spawnSync('git', [...settings, ...command], { cwd: folder, env }).status, 0, command[0]);
  };
  try {
    git('init', '--quiet');
    for (const command of prepare) git(...command);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      writeFileSync(join(folder, path), text);
    }
    return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: folder, env, encoding: 'utf8' });
  } finally {
    rmSync(folder, { recursive: true });
  }
}

test('the script does not depend on import.meta.main', () => {
  assert.ok(!readFileSync(SCRIPT, 'utf8').includes('import.meta.main'));
});

const commit = (message: string) => ['commit', '--quiet', '--allow-empty', '--no-verify', '-m', message];
const onMain = [commit('start'), ['update-ref', 'refs/remotes/origin/main', 'HEAD']];

test('what it found is printed', () => {
  const { status, stdout, stderr } = run({ [ANSWER]: `\n["${symbol}", "${date(2027)}", ${account}]` });
  assert.equal(status, 1);
  assert.equal(
    stderr,
    ['account-like number', 'date before 2028', 'symbol that does not start with ZQ']
      .map((rule) => `${ANSWER}:2: ${rule}\n`)
      .join(''),
  );
  for (const found of [symbol, date(2027), account]) assert.ok(!`${stdout}${stderr}`.includes(found));
});

test('an ignored file is read, or a new one is not', () => {
  const { stderr } = run({ '.gitignore': 'local\n', local: account, new: account });
  assert.equal(stderr, 'new:1: account-like number\n');
});

test('a commit message of this branch is not read, or one that main has is', () => {
  const before = [commit(`old ${account}`), ['update-ref', 'refs/remotes/origin/main', 'HEAD']];
  assert.equal(run({}, [], before).status, 0);
  const { status, stderr } = run({}, [], [...onMain, commit(`new\n\n${account}`)]);
  assert.equal(status, 1);
  assert.match(stderr, /^message of commit [0-9a-f]+:3: account-like number\n$/);
});

test('a missing origin/main fails the check or goes unsaid', () => {
  const { status, stdout } = run({}, [], [commit(account)]);
  assert.equal(status, 0);
  assert.match(stdout, /skipped the commit messages/);
});

test('the text of a pull request is not read', () => {
  const { status, stderr } = run({ body: `Closes it.\nUSD ${amount}`, other: account }, ['--text', 'body']);
  assert.equal(status, 1);
  assert.equal(stderr, 'body:2: amount of money\n');
});
