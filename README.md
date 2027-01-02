# metron

Portfolio analytics, measured. Read-only: no trading, no advice, no ads.

Being built. Needs Node 24 or newer.

| Command         | What it does                                         |
| --------------- | ---------------------------------------------------- |
| `npm ci`        | Installs the packages                                |
| `npm run check` | Checks boundaries, lint, types, tests and the build  |
| `npm run fix`   | Corrects the format, and what the linter can correct |

## Show a stored portfolio

Without these settings the pages show sample data.

| Setting               | What it is                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------- |
| `METRON_DATABASE_URL` | The address of the Postgres database that `take-in` writes to                                         |
| `METRON_PORTFOLIO`    | The names of the portfolios in the statements, with commas between them. The first is the default     |
| `METRON_MARKET`       | The folder with the market's files                                                                    |
| `METRON_FOLLOWS`      | For funds with one price a day, the fund that each moves like, such as `FUND=SPY,OTHER=QQQ`. Optional |
| `METRON_AUTH_URL`     | The address of the sign-in service                                                                    |
| `METRON_OWNER_ID`     | The only visitor who may see the pages, by that service's id                                          |
| `METRON_SIGN_IN_URL`  | Where a visitor signs in                                                                              |

## Add an account of a broker

`sync` takes only accounts that were added before. Run `node src/main.ts account` with `METRON_DATABASE_URL` and `METRON_ACCOUNT_KEY`, type one line with your own values, and press Ctrl+D. Typed in this way, the number of the account is in no file and not in the history of the shell.

```json
{ "source": "flex", "number": "ZQ0001", "portfolio": "main", "name": "One", "taxType": "taxable" }
```

The same command renames an account or corrects its tax type, which is `taxable`, `deferred`, `free` or `null` if you don't know it. The source is `flex` for Interactive Brokers. The command never stores the number either, so keep the key: with another one, the same account would get another id.

## Add a feature

1. Copy `src/features/about/` to `src/features/{name}/`.
2. In `feature.ts`, set the folder name, menu title and `uses` from `holdings`, `history`, `portfolio` and `market`.
3. Export the page component as default in `page.tsx`. The frame reads `?accounts=…` and filters holdings, transactions and evenings for you, with combined evenings in `portfolio.observations`. Set `accounts: "taxable"` in `feature.ts` to limit the choice on that page.
4. Add `(await import('./{name}/feature.ts')).default,` to `src/features/list.ts`. List order sets the menu and the first page opens at `/`.
5. To compare the feature's figures with another program's, add `named.ts`, which gives the results of its `calculate.ts` names that stay, and load it in `feature.ts` as `named`.
6. To have the page's totals checked, add `adds.ts`, which gives each total of its `calculate.ts` with its parts, and load it in `feature.ts` as `adds`.
7. Run `npm run check`, then `npm run start:web` and visit `http://localhost:3000/{name}`.
