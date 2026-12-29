# Architecture

One row per folder. A folder arrives with the first file that needs it.

| Folder            | What it owns                                 |
| ----------------- | -------------------------------------------- |
| `src/core`        | What every page needs: lots, values, returns |
| `src/tax`         | The calculations of the tax page             |
| `src/risk`        | The calculations of the risk page            |
| `src/attribution` | The calculations of the attribution page     |
| `src/data`        | Reading files                                |
| `src/store`       | Connecting to Postgres and applying steps    |
| `db`              | SQL steps in the order they run              |
| `src/brokers`     | Fetching and reading broker reports          |
| `src/features`    | One folder per page                          |
| `src/parts`       | What several pages show                      |
| `scripts`         | The checks of `npm run check`                |
| `test/answers`    | Invented input with the right result         |

`src/brokers/snaptrade.ts` uses `snaptrade-typescript-sdk` for signed requests and reads the answers separately into a statement draft. A draft carries the broker's holdings sync day, completeness flags and counts of unread transaction types. Fetch failures carry only a step and HTTP status; a draft with no known sync day uses `1970-01-01` and is incomplete. The reader keeps distinct fills even when they share a broker reference. Within a broker key, repeated rows with the same identity count once: use the stable transaction ID when available (otherwise the wire ID), together with the timestamp, broker type and parsed fields. The oldest distinct row keeps the broker key; later rows get numbered suffixes that skip raw keys. Take-in is responsible for reconciling changed keys against stored history.
