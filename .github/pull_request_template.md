## Changes

## Upgrade from the target branch

Describe how existing data, saved settings and queued work survive the change.
Include any deployment order or recovery steps. If nothing persisted changes, say so.
For schema or message changes, identify the expand–contract phase and migration
number. Explain how older Workers can roll back or why cleanup is now safe.

## Verification

- [ ] Tested the change on a fresh installation.
- [ ] Verified the upgrade from the PR base with `pnpm --dir packages/database test:upgrade <base-ref>` or the CI upgrade check.
- [ ] Added regression coverage for any changed data or message formats.
