# Database operations

Run the [admin CLI](../packages/admin/src/admin.ts) from the repository root on Node.js 24+ with dependencies installed.
They print JSON and exit with a nonzero code on failure. Keep database credentials in
the environment.

## Migrate PostgreSQL

Kysely records each numbered TypeScript migration in `kysely_migration`.
The runner serializes deployments and commits pending migrations, profile
setup and grants in one transaction. Leave pending messages in their queues.

- **001 · Baseline** installs the conversation schema and bundled PGMQ on a
  fresh database. On an existing installation it checks the conversation
  schema, automation settings and queue formats in place. If validation
  fails, investigate the mismatch before retrying. Never mark a migration
  complete by hand.
- **002 · Expand** adds `sandbox_events.outcome`, backfills earlier results
  and installs a trigger to copy new results. Writes to interactions wait
  during the backfill. The API can then read outcomes directly.
- **Contract in a later release.** An upgraded database retains its existing
  `sandbox_results` view for older Workers. Fresh installs create no view.
  After those Workers retire and the rollback window closes, remove the
  view if present in a new numbered migration.

If a Worker deployment fails after expansion, keep the expanded schema
and retry the deployment or restore the previous Workers.

[GitHub Actions](deployment.md#github-actions) migrates PostgreSQL before each
production deployment using the `DATABASE_MIGRATION_URL` secret. For a manual
migration, set `DATABASE_URL` to the direct TLS connection URL of the target
database using a role that can create schemas, tables and functions.

```sh
pnpm admin migrate --runtime-roles
```

Use `--runtime-roles` for deployments with the `api`, `console` and `worker`
roles so the Worker has permission to update sandbox outcomes. Omit it for
a single-role database. If migration fails, correct the reported problem
and run the command again.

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
