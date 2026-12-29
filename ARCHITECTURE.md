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
| `scripts`         | Checks and staging for the release wheel     |
| `packaging`       | The wheel backend and installed launcher     |
| `test/answers`    | Invented input with the right result         |

## Server release

`npm run bundle` builds fresh Next.js standalone output and an esbuild command targeting Node.js 24. It stages both, the SQL steps and dependency licence texts in `local/wheel/`. Build from a directory without local `.env` files. Next.js reads `METRON_BASE_PATH` at build time; CI sets it to `/dash/next` for the release. An unset path keeps the site at `/`.

The Python wheel uses the PEP 517 build interface and the wheel format with the standard library; no downloaded build backend or Python runtime dependencies are needed. Build it after bundling with `python -m pip wheel --no-index --no-deps --no-build-isolation --wheel-dir dist .`. CI installs and checks that wheel on Node.js 24. The release publishes that same artifact only from successful main-branch CI, with a version ending in the commit count.

Install the wheel with pip. Supply Node.js separately. `metron serve` starts the standalone server with Next.js's `HOSTNAME` and `PORT`. `metron check --node NODE` starts the installed sample site on a free loopback port, checks the page and a script it names, then stops the server. Other command arguments go to the Node entry point unchanged. Before `--`, `NAME=/parameter` loads a decrypted value using the operator's AWS CLI v2 configuration and permissions. The value goes only into the Node process environment, not its command line or an AWS CLI history database.
