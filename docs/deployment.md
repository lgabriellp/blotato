# Cloudflare Workers and Neon

| Project | Worker | Responsibility |
| --- | --- | --- |
| `apps/console` | `bloatato-web` | Serve the Next.js build, record `/api/usage/*` in Analytics Engine and forward other `/api/*` requests through the `API` service binding. |
| `apps/api` | `bloatato-api` | Handle console data, health checks and signed Instagram webhooks. Wake the jobs Worker through `JOBS` once the inbox transaction commits. |
| `apps/worker` | `bloatato-jobs` | Drain PGMQ on demand and run recovery every 15 minutes. |

Only the console has a public route. Its proxy preserves the original hostname,
query and request body. The private API checks the configured hostname for `/api/console`
and verifies Meta requests on `/api/instagram`. The console holds no database
credentials or Instagram secrets. **The console is public.** Anyone who visits
`blotato.lgabriellp.com` can manage profiles and automations. The smoke drain
requires a deployment token even on that hostname.

The [console](https://blotato.lgabriellp.com/) serves the
[presentation](https://blotato.lgabriellp.com/presentation) and
[design system](https://blotato.lgabriellp.com/design-system) on the same domain.
Use `https://blotato.lgabriellp.com/api/instagram` for the Meta callback.
The Worker IDs above retain their original spelling to preserve their secrets
and service bindings.

The jobs schedule processes overdue work, reconciles interrupted sends and
expires waits. A failed wake-up or delayed retry can wait until the next sweep.
The 30-second queue visibility timeout controls redelivery eligibility. Frequent
health probes query Neon and can prevent the database from suspending.

## Usage analytics

In [Cloudflare Web Analytics](https://developers.cloudflare.com/web-analytics/),
filter by host `blotato.lgabriellp.com` and group page views by path. Check
`/presentation`, `/full_presentation` and `/design-system` separately. The root
path includes first visits that redirect to the presentation. Use `console.opened`
to count successful console loads.

With the Cloudflare CLI signed in to the deployment account, run `pnpm analytics`
from the repository root for the last seven days of events. Set
`CLOUDFLARE_ACCOUNT_ID` if you have multiple accounts. The console Worker writes
only the event name to the `blotato_usage` dataset through its `USAGE` binding.
[Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/get-started/)
creates the dataset on the first event after deployment.

| Event | When it counts |
| --- | --- |
| `presentation.opened`, `presentation.full.opened` | The short or full deck loads. |
| `presentation.completed`, `presentation.full.completed` | The last slide appears for the first time per page load, including direct links. |
| `presentation.skipped`, `presentation.full.skipped` | The viewer clicks **Skip to console** on the first slide. |
| `console.opened`, `design_system.opened` | The console loads its data or the design system opens. |
| `automation.created` | A new automation saves successfully. Edits are excluded. |
| `sandbox.started` | The first comment or DM succeeds in a sandbox test. Later replies and design examples are excluded. |
| `github.clicked` | A viewer clicks the presentation’s GitHub link. |

These are estimates of activity. Repeat visits count, browsers can block or
imitate requests, and the query weights sampled events by `_sample_interval`.
Use the database for authoritative business records. Local HTTP previews skip tracking.

## Build

Use Node.js 24+ and pnpm at the repository root. Deployment uses the
[Cloudflare CLI](https://developers.cloudflare.com/cf/) (`cf`, installed with
Wrangler in [packages/infra](../packages/infra)) and [neonctl](https://neon.com/docs/reference/neon-cli).
`pnpm build:edge` builds the console and generates a separate `cf` project in
each app's `.edge` directory. `pnpm check:edge` also runs `cf deploy --dry-run`
for all three. Builds replace these directories. Keep secrets outside them.

| Build variable | Effect |
| --- | --- |
| `API_HYPERDRIVE_ID` | Binds `DB` for webhooks and health checks as `api`. |
| `CONSOLE_HYPERDRIVE_ID` | Binds `CONSOLE_DB` for console requests handled by the API as `console`. |
| `WORKER_HYPERDRIVE_ID` | Binds `DB` on the jobs Worker as `worker`. |
| `CONSOLE_HOST` | Public custom domain. GitHub Actions defaults to `blotato.lgabriellp.com`. |
| `SMOKE_TOKEN_HASH` | Generated per public deployment. Only the API receives the SHA-256 digest. |

Preview URLs and `workers.dev` are disabled for all three Workers.

## GitHub Actions

[Check and deploy](../.github/workflows/deploy.yml) runs Biome, type checks,
Vitest and Cloudflare dry runs for pull requests, including stacked PRs.
The upgrade check uses the exact base commit to initialize a temporary PGlite
database with runtime roles. It verifies that the proposed migrations preserve
profiles, sandbox outcomes, queued work and delivery receipts across two runs.
Merging a pull request into `main` reruns validation on the merge result and deploys it if it is
still the tip of `main`. Direct pushes and unmerged closures do not deploy.
Manual runs on `main` can retry a release. One production job at a time
runs `pnpm admin migrate --runtime-roles` before `pnpm deploy:edge`. A failed migration blocks
all three deployments. A later Worker failure leaves the migration committed,
so follow [expand–contract](operations.md#migrate-postgresql). Expand before
switching Workers and defer cleanup to a later release after the rollback window.

Set two Actions secrets and the account variable from the repository root.
Enter each value at the prompt.

```sh
gh secret set DATABASE_MIGRATION_URL
gh secret set CLOUDFLARE_API_TOKEN
gh variable set CLOUDFLARE_ACCOUNT_ID
```

Use the **direct, unpooled Neon TLS URL** for the same database the Workers
use. The migration role needs permission to create and update the schema,
tables and functions. Only the migration step receives this URL as
`DATABASE_URL`. Use an account-owned Cloudflare token with **Workers Scripts
Write** and **Account Settings Read** on the account, plus **Workers Routes
Write** and **Zone Read** on the console's zone. Bound Hyperdrive
configurations need no extra permission. Keep Instagram credentials in
Cloudflare.

Set the build variables above with `gh variable set NAME` as needed. To
release again after changing settings, select **Actions → Check and deploy →
Run workflow** on `main`, or run `gh workflow run deploy.yml --ref main`.

## First deployment

Run the initial setup locally from the repository root for a new installation.
These commands deploy real Workers. GitHub Actions publishes the console and
runs smoke checks on every production deployment.

1. Create a dedicated Neon database owned by `migrator`. Create the login roles
   `console`, `api` and `worker` in SQL with distinct passwords and no elevated
   membership. The deployment migration grants their table and queue permissions
   inside the migration transaction. It fails if any runtime role is missing.
   The first migration installs the vendored
   [PGMQ SQL](https://github.com/pgmq/pgmq/blob/v1.13.1/INSTALLATION.md) and both
   queues. See [database operations](operations.md) for linking and recovery.
2. Sign in with `pnpm --dir packages/infra exec cf auth login`. For
   [Hyperdrive with Neon](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/neon/),
   use the direct database address and
   [disable query caching](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/).
   Create one configuration per runtime role through `cf hyperdrive create`
   or the dashboard. Export the three Hyperdrive IDs and `CLOUDFLARE_ACCOUNT_ID`
   in your local shell using the variable names above.
3. Set `DATABASE_URL` to the direct migration URL in your local shell. Run the
   migration, then deploy jobs, API and console without a public hostname.

   ```sh
   pnpm admin migrate --runtime-roles &&
     env -u DATABASE_URL -u CONSOLE_HOST -u SMOKE_TOKEN_HASH pnpm deploy:edge
   ```

   With `CONSOLE_HOST` unset, the local build omits the custom domain.
   Use this command only for a new installation.
4. Configure the [Worker secrets](#worker-secrets) and the [GitHub Actions](#github-actions)
   credentials. Set the same Hyperdrive IDs on GitHub. If you use a different
   hostname, set `CONSOLE_HOST` on GitHub to a domain in the deployment account.
5. Run `gh workflow run deploy.yml --ref main` to publish the console and verify
   the deployment. Use this workflow for subsequent releases.
6. For live delivery, link a separate, verified profile. Register
   `https://blotato.lgabriellp.com/api/instagram` with Meta and subscribe to
   comments and messages. Never link the smoke profile to a real account.

## Post-deployment checks

The [local Vitest test](../apps/console/test/smoke.test.tsx) runs the same script
as part of `pnpm test`. It renders the console with a simulated Next.js asset tag,
routes requests through all three Worker handlers in memory and uses a fresh
PGlite database. A delayed inbox message exercises the retry from 202 to 200.
Only the deployed check verifies the actual static export and Cloudflare routing.

Each PostgreSQL migration ensures the dedicated smoke profile exists with
`test=true`, ID `9dc68b8c-44e6-4a47-84c1-4fac02345e3a` and a synthetic account.
Existing profiles default to `test=false`. Public profile edits cannot change
the flag or delete the test profile. Incoming Meta webhooks ignore test
profiles. The worker records synthetic receipts and skips Meta history lookups.

[The QA smoke script](../packages/qa/src/smoke.ts) loads the console, checks
`/api/health`, verifies the expected test profile in `/api/console`, then
calls `POST /api/test-tenants/{tenant_id}/drain` with a fresh bearer token.
The workflow masks the token and rotates it on each public release. With no
hash configured the endpoint is disabled. Live and missing tenants return 404.

The worker expires overdue waits and drains that tenant's inbox and outbox,
including any follow-up work. It returns 202 while delayed, leased or remaining
jobs exist. The script retries until it gets 200 with zero pending jobs or
the 100-second budget expires. Waiting for a person is an idle state.
Checks never enqueue synthetic conversations or contact Meta. A failed
check fails the release job. Restore affected Worker versions manually
and keep the committed migration.

## Worker secrets

| Worker | Secret | Value |
| --- | --- | --- |
| `bloatato-api` | `INSTAGRAM_APP_SECRET` | Meta app secret for POST signatures |
| `bloatato-api` | `INSTAGRAM_VERIFY_TOKEN` | Random secret shared with Meta for webhook verification |
| `bloatato-jobs` | `INSTAGRAM_TOKENS` | JSON object mapping professional account IDs to access tokens |
| `bloatato-jobs` | `INSTAGRAM_HISTORY_TOKENS` | Optional JSON object for history-only account access |
| API | `DATABASE_URL` | Pooled TLS URL for `api` when its Hyperdrive binding is omitted |
| API | `CONSOLE_DATABASE_URL` | Pooled TLS URL for `console` when its Hyperdrive binding is omitted |
| Jobs | `DATABASE_URL` | Pooled TLS URL for `worker` when its Hyperdrive binding is omitted |

The Instagram secrets are optional. Without both Meta secrets, `/api/instagram`
returns 404 for every request and never opens the database. Without an access
token for an account, the jobs Worker never calls the Graph API for it: its
deliveries stay queued and are logged as `delivery.unconfigured`, and recovery
skips its history lookups. The console, health checks and smoke drain work
without them. Once the secrets are added, the next sweep retries the queued
deliveries whose conversations have not expired.

## Upgrade from two Workers

Keep the configured public hostname. Deploy `apps/worker` and
`apps/api` first with `pnpm --dir apps/worker deploy:edge` and
`pnpm --dir apps/api deploy:edge`. Set the two Meta verification secrets on
`bloatato-api` from the original secret store. Bind the same database via
the three Hyperdrive configurations or the separate pooled URLs. Keep account tokens on `bloatato-jobs`.

Deploy `apps/console` with `pnpm --dir apps/console deploy:edge`. Verify
console access, health and Meta webhook delivery on the existing URL. Then
remove the old Meta verification secrets and any database URL from
`bloatato-web`. No change to queue names or the callback URL is required.
