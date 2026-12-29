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
| `scripts`         | The checks of `npm run check`                |
| `test/answers`    | Invented input with the right result         |

`node src/main.ts take-in` upgrades Postgres at `METRON_DATABASE_URL`, then reads statement and evening JSON lines from standard input. `src/store/take-in.ts` serializes imports and stores each run in one transaction. Only complete snapshots replace holdings or open lots; history and brought evenings only fill missing keys. A successful run prints one JSON line of counts, including distinct statement accounts and how many have incomplete snapshots after the run. A failure exits nonzero and reports the step or input line without its contents.

`node src/main.ts evening --market DIR` uses the latest SPY history day, not the wall clock. It reads the held symbols and needed FX rates through the Parquet reader, using only that day's closes, and fails without writing if more than half of the holding rows lack a close. The job shares the Postgres transaction lock with `take-in` so it sees a consistent set of account snapshots. It refuses incomplete holdings snapshots and market days older than an `own` evening. `src/core/evening.ts` values each account and selects the transactions to count. The job stores their counted dates and the `own` rows together: the same day can be replaced, earlier days are not rewritten, and missed evenings stay gaps. Success prints one JSON line with numeric day (`YYYYMMDD`), account and unpriced holding counts, elapsed milliseconds, and peak resident memory in MB. Failure exits nonzero with a step diagnostic for the caller to handle and retry.

`src/data/filings.ts` reads the collector's SEC filing Parquet files with the same `hyparquet` reader as market data. It returns only the facts needed by `src/core/company.ts`, preserving the latest US GAAP report date and whether foreign forms were present even when those rows are discarded. The company calculation takes filings, prices and splits as inputs. The company figures page can pass the reader's result directly and supply the valuation date for the 15-month freshness check.

`src/brokers/snaptrade.ts` uses `snaptrade-typescript-sdk` for signed requests. The fetcher handles HTTP `Retry-After` because the SDK's built-in retry uses fixed delays. The reader takes the answers and the clock value as inputs and makes a statement draft dated to the holdings sync. A draft with no known sync day uses `1970-01-01` and is incomplete. Fetch failures carry only a step and HTTP status; unread transaction types are counted separately from readable rows. Distinct fills keep distinct keys, even when they share a broker reference. The draft does not write to storage; reconciliation of changed keys against stored history belongs in take-in.
