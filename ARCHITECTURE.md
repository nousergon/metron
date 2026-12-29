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
| `packaging`       | The wheel's build backend, command and tests |
| `scripts`         | The checks of `npm run check` and the bundle |
| `test/answers`    | Invented input with the right result         |
