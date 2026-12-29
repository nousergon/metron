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
| `src/features`    | One folder per page                          |
| `src/parts`       | What several pages show                      |
| `scripts`         | Checks and staging the server bundle         |
| `packaging`       | The Python wheel and its command wrapper     |
| `test/answers`    | Invented input with the right result         |

`node src/main.ts take-in` upgrades Postgres at `METRON_DATABASE_URL`, then reads statement and evening JSON lines from standard input. `src/store/take-in.ts` serializes imports and stores each run in one transaction. Only complete snapshots replace holdings or open lots; history and brought evenings only fill missing keys. A successful run prints one JSON line of counts, including distinct statement accounts and how many have incomplete snapshots after the run. A failure exits nonzero and reports the step or input line without its contents.

`node src/main.ts evening --market DIR` uses the latest SPY history day. The job shares the Postgres transaction lock with `take-in` and rejects incomplete holdings snapshots, snapshots newer than the market day, and market days older than an `own` evening. It reads each held symbol and needed FX rate once through the Parquet reader. `src/core/evening.ts` values each account using only that day's closes and broker values and selects the transactions to count. If more than half of all holding rows remain unpriced, the job fails without writing. Otherwise it stores counted dates and `own` rows together. A rerun replaces only the current day and missed evenings stay gaps. Success prints one JSON line with numeric day (`YYYYMMDD`), account and unpriced holding counts, elapsed milliseconds, and peak resident memory in MB. Failure exits nonzero with a step diagnostic for the caller to handle and retry.

`src/data/filings.ts` reads the collector's SEC filing Parquet files with the same `hyparquet` reader as market data. It returns only the facts needed by `src/core/company.ts`, preserving the latest US GAAP report date and whether foreign forms were present even when those rows are discarded. The company calculation takes filings, prices and splits as inputs. The company figures page can pass the reader's result directly and supply the valuation date for the 15-month freshness check.

`src/brokers/snaptrade.ts` uses `snaptrade-typescript-sdk` for signed requests. The fetcher handles HTTP `Retry-After` because the SDK's built-in retry uses fixed delays. The reader takes the answers and the clock value as inputs and makes a statement draft dated to the holdings sync. A draft with no known sync day uses `1970-01-01` and is incomplete. Fetch failures carry only a step and HTTP status; unread transaction types are counted separately from readable rows. Distinct fills keep distinct keys, even when they share a broker reference. The draft does not write to storage; reconciliation of changed keys against stored history belongs in take-in.

## Server release

CI builds with `METRON_BASE_PATH=/dash/next`. After the Next.js build, `npm run bundle` stages the standalone server and static files, the esbuild command, SQL steps and licence notices under `packaging/metron`. The command sits in `command/bin` so the upgrade code still finds `../../db`. The sample uses no image optimization, so the platform-specific sharp binaries stay out of the wheel.

`python -m pip wheel --no-deps --wheel-dir dist .` builds version `0.0.N`, where N counts commits reachable from HEAD. Setuptools uses `MANIFEST.in` to include the staged trees recursively, including Next.js's hidden `.next` directory. CI installs the wheel, checks that it contains the staged files, and runs the installed smoke check. A successful CI push on main releases the same artifact on GitHub.

The server supplies Node.js 24 and the AWS CLI for parameter reads. Run `metron --node PATH [NAME=/parameter ...] COMMAND [ARGUMENT ...]`. The wrapper reads decrypted values from Systems Manager Parameter Store into the child environment and replaces itself with Node.js. `serve` uses `HOSTNAME` and `PORT`. `check` starts a temporary loopback server and checks the sample page, its security headers and a linked script. Other commands go to the bundled `src/main.ts`.
