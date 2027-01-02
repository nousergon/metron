# AGENTS.md

`CLAUDE.md` is a symlink to this file.

## This repository is public

Never commit or write in an issue: credentials or where they are kept; account ids, resource names, hostnames or instance ids; text from a private repository; prices, vendor terms or customers; personal data. Such facts belong in the operator's private configuration, and code reads them from there. CI scans for common shapes as a backstop.
Everything in tests and samples is invented. Invented symbols start with `ZQ` and invented dates are in 2028 or later. Amounts of money in tests and texts are one digit and zeros, such as $5,000, or below 100: the check of a pull request refuses others. Public currency codes and index funds such as SPY keep their names.

## Working here

- Use a branch and a pull request. Run `npm run check` before pushing.
- A review goes by [these 14 checks](https://github.com/nousergon/nousergon-lib/blob/main/src/nousergon_lib/review-rubric.md). Go through them before you open a pull request.
- `ARCHITECTURE.md` says what each module owns. Prefer deleting code to adding it.
- Add a feature in one folder under `src/features/` and one line in `src/features/list.ts`. Keep the description in `feature.ts` and load `page.tsx` lazily.
- A feature never uses another feature's folder. What two need moves to a shared folder.
- Put styles in a stylesheet because the browser blocks the `style` attribute under our Content Security Policy.
- Every page fits a phone 390 pixels wide. `scripts/phone.ts` measures it.
- Calculations read no database, no file and no clock. They get everything from their caller.
- Database steps only add so an older release can still run after a rollback.
- Use a dependency only when Node's own library can't do the job.
- Keep a test only if it is the one that would catch a failure, and name it for that failure.
- Log a key step once, as one JSON line with the run id. Never log a secret or an outside service's raw error text.
