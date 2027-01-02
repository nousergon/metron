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

`node src/main.ts sync` upgrades Postgres, fetches one Interactive Brokers Flex report with `METRON_FLEX_TOKEN` and `METRON_FLEX_QUERY`, and stores its statements through `takeIn` in one transaction. It only reads at the broker. `METRON_ACCOUNT_KEY` is the key of the account ids and needs at least 32 characters. Only accounts already stored with the source `flex` are taken, and their portfolio, name and tax type stay. The job holds the lock of `take-in` from reading those accounts until it has counted. The last line is JSON: `complete`, `incomplete` and `unknown` accounts, `differed` and `failure`. `differed` counts the transactions and sold lots that differ from the stored ones, which stay. An account is complete when its stored statement has full holdings, lots and cash, the newest statement in the report is of that same day, all its statements in the report have full transactions, and none of its history differed. Every other `flex` account is incomplete, also one that the report leaves out. A failure exits nonzero, and counts it doesn't know are `null`. Its kind is `expired` for the token, `no known account`, or the step that failed: `settings`, `short key`, `fetch`, `accounts`, `report`, `store`, `check` (after storing), `arguments`, `database connection`, `database upgrade` or `database close`.

`node src/main.ts account` adds one account of a broker, which `sync` then takes. It reads one JSON object with `source`, `number`, `portfolio`, `name` and `taxType` from its standard input, and makes the id from the source and the number with `METRON_ACCOUNT_KEY`. The number is never stored or printed. For an account that is there, it replaces the portfolio, name and tax type under the lock of `take-in`. It prints how many accounts were `added` and `changed`. A failure names the field and not its value.

`node src/main.ts evening --market DIR` uses the latest SPY history day. The job shares the Postgres transaction lock with `take-in` and rejects incomplete holdings snapshots, snapshots newer than the market day, and market days older than an `own` evening. It reads each held symbol and needed FX rate once through the Parquet reader. `src/core/evening.ts` values each account using only that day's closes and broker values and selects the transactions to count. If more than half of all holding rows remain unpriced, the job fails without writing. Otherwise it stores counted dates and `own` rows together. A rerun replaces only the current day and missed evenings stay gaps. Success prints one JSON line with numeric day (`YYYYMMDD`), account and unpriced holding counts, elapsed milliseconds, and peak resident memory in MB. Failure exits nonzero with a step diagnostic for the caller to handle and retry.

`node src/main.ts figures --market DIR --portfolio NAME` prints the named figures of every feature that has a `named.ts`, one JSON line each, in the order account, name, subject. They are those of the evening of the index's last close: no quotes, and no price, rate, trade or evening of a later day. An account whose holdings are incomplete or newer than that day is an error, as for `evening`. An account's figures are those that its pages show when it is chosen alone; the account `all` has those of the whole portfolio. A holding also has what the groups of columns about the stock itself show, named by group and column, such as `trading.rsi`; `src/features/holdings/groups/list.ts` lists these groups. The command only reads. It upgrades nothing, so a database that lacks a step is an error. The error output gets one line with the number of figures and of unknown ones. `src/core/compare.ts` compares two such lists.

`node src/main.ts compare --market DIR --portfolio NAME` takes such a list of another program from its standard input, makes ours, and stores both sides in `figure` in one transaction, in place of an earlier comparison of that evening. `side` says who has the figure, `same` is null unless both do, and `subject` is empty for one without a subject. Lists without a common figure are an error. Every account needs a recorded evening of that day. The lines of the input carry no day, so the caller sends those of the same evening. Success prints one JSON line with the day (`YYYYMMDD`), the counts, and for each name that differs how many do. It has no account, symbol or amount. Differences are no failure.

`node src/main.ts explain --name NAME --reason TEXT --from DAY [--account NAME]` says why the figures of that name differ from that day on, in one account or in all. `compare` stores such a difference like any other, but counts it under `explained` and not under `different` or the name. The same explanation again replaces the sentence. Only `src/jobs/compare.ts` uses the table `explained`, where an empty `account` stands for all. The account `all` is, as in `figures`, that of the whole portfolio.

`src/data/filings.ts` reads the collector's SEC filing Parquet files with the same `hyparquet` reader as market data. It returns only the facts needed by `src/core/company.ts`, preserving the latest US GAAP report date and whether foreign forms were present even when those rows are discarded. The company calculation takes filings, prices and splits as inputs. The company figures page can pass the reader's result directly and supply the valuation date for the 15-month freshness check.

`src/data/source.ts` makes the object that the pages take, like the one in `src/data/sample.ts`, from a stored portfolio and the collector's folder. A symbol that is stored in another currency than that of its prices gets nothing of the market for any account, because the calculations know a stock by its symbol alone.

`src/brokers/snaptrade.ts` uses `snaptrade-typescript-sdk` for signed requests. The fetcher handles HTTP `Retry-After` because the SDK's built-in retry uses fixed delays. The reader takes the answers and the clock value as inputs and makes a statement draft dated to the holdings sync. A draft with no known sync day uses `1970-01-01` and is incomplete. Fetch failures carry only a step and HTTP status; unread transaction types are counted separately from readable rows. Distinct fills keep distinct keys, even when they share a broker reference. The draft does not write to storage; reconciliation of changed keys against stored history belongs in take-in.

## Server release

CI builds Next.js with `METRON_BASE_PATH=/dash/next`. After that build, `npm run bundle` stages the standalone server and static files, licences, database steps and esbuild command. Next.js image optimization is disabled so the wheel does not need a platform-specific image optimizer. The command lives at `metron/command/bin/main.mjs` so the store still finds `../../db/`. The PEP 517 hook uses the pinned pip's distlib to include the entire staged tree, including hidden Next.js directories.

With full history, `python -m nousergon_lib.release_channel ensure-version-anchor` restores the initial version tag locally if needed. `python -m pip wheel --no-deps -w dist .` counts commits since the version tag for the post-release number. CI installs and checks the wheel. After a successful push build on main, the release workflow publishes that candidate with its host lock and manifest. A scheduled check looks for a missing or invalid release.

Run `metron --node PATH [NAME=/parameter ...] COMMAND [ARGUMENT ...]` with a separately installed Node.js 24 or newer. The launcher reads required parameters from Parameter Store into the process environment. `serve` uses `HOSTNAME` and `PORT`. `check` loads the bundled command without a database, then starts a temporary loopback server and checks that the first page renders sample accounts, includes security and cache headers, and names a script the server can return. Other commands run the bundled command line.
