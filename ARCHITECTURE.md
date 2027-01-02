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
| `src/jobs`        | What the command line runs                   |
| `db`              | SQL steps in the order they run              |
| `src/brokers`     | Fetching and reading broker reports          |
| `src/web`         | Who is visiting, and who may see the pages   |
| `src/features`    | One folder per page                          |
| `src/parts`       | What several pages show                      |
| `scripts`         | Checks and staging the release files         |
| `packaging`       | The wheel, its launcher and installed checks |
| `test/answers`    | Invented input with the right result         |

`node src/main.ts take-in` upgrades Postgres at `METRON_DATABASE_URL`, then reads statement and evening JSON lines from standard input. `src/store/take-in.ts` serializes imports and stores each run in one transaction. Only complete snapshots replace holdings or open lots; history and brought evenings only fill missing keys. A successful run prints one JSON line of counts, including distinct statement accounts and how many have incomplete snapshots after the run. A failure exits nonzero and reports the step or input line without its contents.

`node src/main.ts sync` upgrades Postgres, then asks Interactive Brokers and after it SnapTrade. One that fails doesn't stop the other. It fetches one Flex report with `METRON_FLEX_TOKEN` and `METRON_FLEX_QUERY`, and from SnapTrade each wanted account with `METRON_SNAPTRADE_CLIENT`, `METRON_SNAPTRADE_KEY`, `METRON_SNAPTRADE_USER` and `METRON_SNAPTRADE_SECRET`. Without any of these four SnapTrade is skipped; with only some of them it fails. The statements of each source are stored through `takeIn` in one transaction. It only reads at the brokers. `METRON_ACCOUNT_KEY` is the key of the account ids and needs at least 32 characters. Each source takes only accounts already stored with its name, `flex` or `snaptrade`, and their portfolio, name and tax type stay. So an account that both show comes from one of them. The job holds the lock of `take-in` from reading those accounts until it has counted. The last line is JSON with the same numbers under `flex` and `snaptrade`, or `skipped` in place of SnapTrade's: `complete`, `incomplete` and `unknown` accounts, `differed` and `failure`. `differed` counts the transactions and sold lots that differ from the stored ones, which stay. An account is complete when its stored statement has full holdings, cash and, from Interactive Brokers, lots (SnapTrade lists none), the newest statement that came in is of that same day, all its statements that came in have full transactions, and none of its history differed. Every other account of the source is incomplete, also one that the broker leaves out. An account of SnapTrade whose fetch failed, or of which it has no full and fresh list of holdings, keeps what is stored. Two runs of the job never overlap: the second waits before it asks a broker. A failure of either exits nonzero, and counts it doesn't know are `null`. Its kind is `expired` for the token, `no known account`, `account` when one of SnapTrade's accounts could not be fetched or read, or the step that failed: `settings`, `short key`, `fetch`, `accounts`, `report`, `store`, `check` (after storing), `arguments`, `database connection`, `database upgrade`, `lock` or `database close`.

`node src/main.ts evening --market DIR` uses the latest SPY history day. The job shares the Postgres transaction lock with `take-in` and rejects incomplete holdings snapshots, snapshots newer than the market day, and market days older than an `own` evening. It reads each held symbol and needed FX rate once through the Parquet reader. `src/core/evening.ts` values each account using only that day's closes and broker values and selects the transactions to count. If more than half of all holding rows remain unpriced, the job fails without writing. Otherwise it stores counted dates and `own` rows together. A rerun replaces only the current day and missed evenings stay gaps. Success prints one JSON line with numeric day (`YYYYMMDD`), account and unpriced holding counts, elapsed milliseconds, and peak resident memory in MB. Failure exits nonzero with a step diagnostic for the caller to handle and retry.

`node src/main.ts figures --market DIR --portfolio NAME` prints the named figures of every feature that has a `named.ts`, one JSON line each, in the order account, name, subject. They are those of the evening of the index's last close: no quotes, and no price, rate, trade or evening of a later day. An account whose holdings are incomplete or newer than that day is an error, as for `evening`. An account's figures are those that its pages show when it is chosen alone; the account `all` has those of the whole portfolio. The command only reads. It upgrades nothing, so a database that lacks a step is an error. The error output gets one line with the number of figures and of unknown ones. `src/core/compare.ts` compares two such lists.

`src/data/filings.ts` reads the collector's SEC filing Parquet files with the same `hyparquet` reader as market data. It returns only the facts needed by `src/core/company.ts`, preserving the latest US GAAP report date and whether foreign forms were present even when those rows are discarded. The company calculation takes filings, prices and splits as inputs. The company figures page can pass the reader's result directly and supply the valuation date for the 15-month freshness check.

`src/data/source.ts` makes the object that the pages take, like the one in `src/data/sample.ts`, from a stored portfolio and the collector's folder. A symbol that is stored in another currency than that of its prices gets nothing of the market for any account, because the calculations know a stock by its symbol alone.

`src/brokers/snaptrade.ts` uses `snaptrade-typescript-sdk` for signed requests. The fetcher handles HTTP `Retry-After` because the SDK's built-in retry uses fixed delays. The reader takes the answers and the clock value as inputs and makes a statement draft dated to the holdings sync. A draft with no known sync day uses `1970-01-01` and is incomplete. Fetch failures carry only a step and HTTP status; unread transaction types are counted separately from readable rows. Distinct fills keep distinct keys, even when they share a broker reference. The draft does not write to storage; reconciliation of changed keys against stored history belongs in take-in.

## Server release

CI builds Next.js with `METRON_BASE_PATH=/dash/next`. After that build, `npm run bundle` stages the standalone server and static files, licences, database steps and esbuild command. Next.js image optimization is disabled so the wheel does not need a platform-specific image optimizer. The command lives at `metron/command/bin/main.mjs` so the store still finds `../../db/`. The PEP 517 hook uses the pinned pip's distlib to include the entire staged tree, including hidden Next.js directories.

With full history, `python -m nousergon_lib.release_channel ensure-version-anchor` restores the initial version tag locally if needed. `python -m pip wheel --no-deps -w dist .` counts commits since the version tag for the post-release number. CI installs and checks the wheel. After a successful push build on main, the release workflow publishes that candidate with its host lock and manifest. A scheduled check looks for a missing or invalid release.

Run `metron --node PATH [NAME=/parameter ...] COMMAND [ARGUMENT ...]` with a separately installed Node.js 24 or newer. The launcher reads required parameters from Parameter Store into the process environment. `serve` uses `HOSTNAME` and `PORT`. `check` loads the bundled command without a database, then starts a temporary loopback server and checks that the first page renders sample accounts, includes security and cache headers, and names a script the server can return. Other commands run the bundled command line.
