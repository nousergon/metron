# Architecture

One row per folder. A folder arrives with the first file that needs it.

| Folder            | What it owns                                 |
| ----------------- | -------------------------------------------- |
| `src/core`        | What every page needs: lots, values, returns |
| `src/tax`         | The calculations of the tax page             |
| `src/risk`        | The calculations of the risk page            |
| `src/attribution` | The calculations of the attribution page     |
| `src/data`        | Reading files                                |
| `src/store`       | Postgres connections, steps and atomic input |
| `src/jobs`        | Loading and storing scheduled calculations   |
| `db`              | SQL steps in the order they run              |
| `src/brokers`     | Fetching and reading broker reports          |
| `src/web`         | Who is visiting, and who may see the pages   |
| `src/features`    | One folder per page                          |
| `src/parts`       | What several pages show                      |
| `scripts`         | Checks and staging the release files         |
| `packaging`       | The wheel, its launcher and installed checks |
| `test/answers`    | Invented input with the right result         |

`node src/main.ts take-in` upgrades Postgres at `METRON_DATABASE_URL`, then reads statement and evening JSON lines from standard input. `src/store/take-in.ts` serializes imports and stores each run in one transaction. Only complete snapshots replace holdings or open lots; history and brought evenings only fill missing keys. A successful run prints one JSON line of counts, including distinct statement accounts and how many have incomplete snapshots after the run. A failure exits nonzero and reports the step or input line without its contents.

`node src/main.ts sync` upgrades Postgres, fetches one Interactive Brokers Flex report with `METRON_FLEX_TOKEN` and `METRON_FLEX_QUERY`, and stores its statements through `take-in` in one transaction. It only reads at the broker. `src/brokers/account-id.ts` turns the broker's account number into the stored id with `METRON_ACCOUNT_KEY`, which needs at least 32 characters. Only accounts already stored with the source `flex` are taken, with their stored portfolio, name and tax type; others are only counted. It holds the lock of `take-in` from reading those accounts until it is done. The last line is JSON: `complete`, `incomplete` and `unknown` accounts, `differed` and `failure`. `differed` counts the transactions and closed lots that differ from the stored ones, which stay. A complete account has full holdings, open lots and cash in the stored statement, and full transactions in the report without such a difference; a stored account that the report leaves out is incomplete. A failure before `check` stores nothing. Every failure leaves the counts it doesn't know `null` and exits nonzero. Its kind is `expired` for the token, or the step that failed: `settings`, `short key`, `fetch` (also an answer that is not whole XML), `accounts`, `report`, `no known account`, `store`, `check` (reading back what was stored), or the command's own `arguments`, `database connection`, `database upgrade` or `database close`.

`node src/main.ts evening --market DIR` uses the latest SPY history day. The job shares the Postgres transaction lock with `take-in` and rejects incomplete holdings snapshots, snapshots newer than the market day, and market days older than an `own` evening. It reads each held symbol and needed FX rate once through the Parquet reader. `src/core/evening.ts` values each account using only that day's closes and broker values and selects the transactions to count. If more than half of all holding rows remain unpriced, the job fails without writing. Otherwise it stores counted dates and `own` rows together. A rerun replaces only the current day and missed evenings stay gaps. Success prints one JSON line with numeric day (`YYYYMMDD`), account and unpriced holding counts, elapsed milliseconds, and peak resident memory in MB. Failure exits nonzero with a step diagnostic for the caller to handle and retry.

`src/data/filings.ts` reads the collector's SEC filing Parquet files with the same `hyparquet` reader as market data. It returns only the facts needed by `src/core/company.ts`, preserving the latest US GAAP report date and whether foreign forms were present even when those rows are discarded. The company calculation takes filings, prices and splits as inputs. The company figures page can pass the reader's result directly and supply the valuation date for the 15-month freshness check.

`src/brokers/snaptrade.ts` uses `snaptrade-typescript-sdk` for signed requests. The fetcher handles HTTP `Retry-After` because the SDK's built-in retry uses fixed delays. The reader takes the answers and the clock value as inputs and makes a statement draft dated to the holdings sync. A draft with no known sync day uses `1970-01-01` and is incomplete. Fetch failures carry only a step and HTTP status; unread transaction types are counted separately from readable rows. Distinct fills keep distinct keys, even when they share a broker reference. The draft does not write to storage; reconciliation of changed keys against stored history belongs in take-in.

## Server release

CI builds Next.js with `METRON_BASE_PATH=/dash/next`. After that build, `npm run bundle` stages the standalone server and static files, licences, database steps and esbuild command. Next.js image optimization is disabled so the wheel does not need a platform-specific image optimizer. The command lives at `metron/command/bin/main.mjs` so the store still finds `../../db/`. The PEP 517 hook uses the pinned pip's distlib to include the entire staged tree, including hidden Next.js directories.

With full history, `python -m nousergon_lib.release_channel ensure-version-anchor` restores the initial version tag locally if needed. `python -m pip wheel --no-deps -w dist .` counts commits since the version tag for the post-release number. CI installs and checks the wheel. After a successful push build on main, the release workflow publishes that candidate with its host lock and manifest. A scheduled check looks for a missing or invalid release.

Run `metron --node PATH [NAME=/parameter ...] COMMAND [ARGUMENT ...]` with a separately installed Node.js 24 or newer. The launcher reads required parameters from Parameter Store into the process environment. `serve` uses `HOSTNAME` and `PORT`. `check` loads the bundled command without a database, then starts a temporary loopback server and checks that the first page renders sample accounts, includes security and cache headers, and names a script the server can return. Other commands run the bundled command line.
