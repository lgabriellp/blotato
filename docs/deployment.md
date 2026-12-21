# Cloudflare Workers and Neon

| Project | Worker | Responsibility |
| --- | --- | --- |
| `apps/console` | `bloatato-web` | Serve the Next.js build and forward `/api/*` through the `API` service binding. |
| `apps/api` | `bloatato-api` | Handle console data, health checks and signed Instagram webhooks. Wake the jobs Worker through `JOBS` once the inbox transaction commits. |
| `apps/worker` | `bloatato-jobs` | Drain PGMQ on demand and run recovery every 15 minutes. |

Only the console has a public route. Its proxy preserves the original hostname,
query and request body. The private API checks `CONSOLE_HOST` for `/api/console`
and verifies Meta requests on `/api/instagram`. The console holds no database
credentials or Instagram secrets.

The jobs schedule processes overdue work, reconciles interrupted sends and
expires waits. A failed wake-up or delayed retry can wait until the next sweep.
The 30-second queue visibility timeout controls redelivery eligibility. Frequent
health probes query Neon and can prevent the database from suspending.

## Build

Use Node.js 24+ and pnpm at the repository root. Deployment uses the
[Cloudflare CLI](https://developers.cloudflare.com/cf/) (`cf`, installed in
each app) and [neonctl](https://neon.com/docs/reference/neon-cli).
`pnpm build:edge` builds the console and generates a separate `cf` project in
each app's `.edge` directory. `pnpm check:edge` also runs `cf deploy --dry-run`
for all three. Builds replace these directories. Keep secrets outside them.

| Build variable | Effect |
| --- | --- |
| `HYPERDRIVE_ID` | Binds `DB` on the API and jobs Workers. |
| `CONSOLE_HOST` | Allows console data requests on this exact hostname. Sets the public custom domain unless `WORKERS_DEV=true`. |
| `WORKERS_DEV=true` | Serves the console on `workers.dev`. Set `CONSOLE_HOST` to its full protected hostname. |

Preview URLs are disabled. The API and jobs Workers always disable `workers.dev`.

## First deployment

1. Create a dedicated Neon database, for example with
   `neonctl projects create --name bloatato --database bloatato --output json`.
   Set `DATABASE_URL` locally to its direct TLS connection string and run
   `pnpm admin migrate` as the schema owner. This installs the vendored
   [PGMQ SQL](https://github.com/pgmq/pgmq/blob/v1.13.1/INSTALLATION.md) and both
   queues. See [database operations](operations.md) for linking and recovery.
2. Sign in with `pnpm --dir apps/api exec cf auth login`. For
   [Hyperdrive with Neon](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/neon/),
   use the direct database address and
   [disable query caching](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/).
   Create the configuration through `cf hyperdrive create` or the dashboard.
   Export the returned ID as `HYPERDRIVE_ID` for every build and deployment.
3. Initially leave both `CONSOLE_HOST` and `WORKERS_DEV` unset. Run
   `pnpm deploy:edge` to deploy jobs, API and console in order using
   `cf deploy --no-provision`. The API rejects console requests without a
   configured hostname.
4. Configure the secrets below via `cf workers secrets` or the dashboard.
5. **Before exposing the hostname**, protect it with a
   [Cloudflare Access self-hosted application](https://developers.cloudflare.com/workers/configuration/cloudflare-access/).
   Allow only the designated administrators. Exempt only the exact
   `/api/instagram` path for Meta. The hostname check alone provides no
   authentication. Every admitted administrator can manage all profiles.
6. Set `CONSOLE_HOST` to your protected hostname, such as `console.example.org`.
   Run `pnpm deploy:edge` again. Keep the same host settings for every deploy.
   Verify unauthenticated visitors cannot read `/api/console`. After Access
   sign-in, `/api/health` should return HTTP 200 and the console should load.
7. Create and link a test profile. Register `https://console.example.org/api/instagram`
   on your actual hostname and subscribe to comments and messages. Verify a
   complete pricing conversation on a controlled account and inspect jobs logs.

## Worker secrets

| Worker | Secret | Value |
| --- | --- | --- |
| `bloatato-api` | `INSTAGRAM_APP_SECRET` | Meta app secret for POST signatures |
| `bloatato-api` | `INSTAGRAM_VERIFY_TOKEN` | Random secret shared with Meta for webhook verification |
| `bloatato-jobs` | `INSTAGRAM_TOKENS` | JSON object mapping professional account IDs to access tokens |
| `bloatato-jobs` | `INSTAGRAM_HISTORY_TOKENS` | Optional JSON object for history-only account access |
| API and jobs | `DATABASE_URL` | Neon pooled TLS connection string when Hyperdrive is omitted |

## Upgrade from two Workers

Keep the current public hostname and Access policy. Deploy `apps/worker` and
`apps/api` first with `pnpm --dir apps/worker deploy:edge` and
`pnpm --dir apps/api deploy:edge`. Set the two Meta verification secrets on
`bloatato-api` from the original secret store. Bind the same database via
Hyperdrive or the pooled URL. Keep account tokens on `bloatato-jobs`.

Deploy `apps/console` with `pnpm --dir apps/console deploy:edge`. Verify
console access, health and Meta webhook delivery on the existing URL. Then
remove the old Meta verification secrets and any database URL from
`bloatato-web`. No change to queue names or the callback URL is required.
