# Database operations

Run the [admin CLI](../packages/admin/src/admin.mjs) from the repository root on Node.js 24+ with dependencies installed.
They print JSON and exit with a nonzero code on failure. Keep database credentials in
the environment.

## Migrate PostgreSQL

For the first deployment of the conversation schema, provision a fresh database
and point the API, worker and migration job at it together. Existing databases
and pending queue messages use an incompatible format.

[GitHub Actions](deployment.md#github-actions) migrates PostgreSQL before each
production deployment using the `DATABASE_MIGRATION_URL` secret. For a manual
migration, set `DATABASE_URL` to the direct TLS connection URL of the target
database using a role that can create schemas, tables and functions.

```sh
pnpm admin migrate
```

The command runs the schema upgrades and queue setup in one transaction.
It installs the bundled PGMQ SQL when the functions are absent. If migration
fails, correct the reported problem and run the command again.

The other commands use `DATABASE_URL` when set. Without it they open
`apps/api/.data` in PGlite and apply migrations automatically. Stop the local
app before using that directory. Set `PGLITE_DIR` to an absolute path to
inspect a different local data directory.

## Link a verified Instagram account

Create the profile in the console. Verify ownership of the professional
account independently and confirm the numeric Instagram account ID.
Use `profiles` to find the profile’s `tenant_id`. Check the target database
and both IDs carefully because the binding is permanent.

```sh
pnpm admin profiles
pnpm admin link "$TENANT_ID" "$INSTAGRAM_ACCOUNT_ID"
```

Repeating the same link is safe. Linking does not provision tokens or
subscribe to webhooks. See [deployment](deployment.md) for those steps.

## Review exhausted deliveries

List confirmed transient failures that exhausted all three retries.
Uncertain deliveries stay with the automated history worker.

```sh
pnpm admin dead-letters "$TENANT_ID"
```

Investigate the action using its `conversation_id`, `step_index` and logs.
After handling it manually, record the resolution using those same identifiers.

```sh
pnpm admin resolve "$TENANT_ID" "$CONVERSATION_ID" "$STEP_INDEX"
```

Resolution timestamps the dead letter and removes it from the open list.
The failed conversation stays closed. The command never sends a message or
enqueues another attempt.
