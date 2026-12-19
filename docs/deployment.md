# Cloudflare Workers and Neon

The web Worker serves the Next.js build and runs the same request handlers as
the local Next.js routes. The studio loads its data from `/api/studio` after
the page opens. Static files contain no profile data.

The private jobs Worker drains PGMQ on demand. After committing a webhook,
the web Worker wakes it through the `JOBS` service binding. A 15-minute Cron
Trigger also processes overdue work, reconciles interrupted sends and expires
waits. A failed wake-up or delayed retry can therefore wait until the next
sweep. The 30-second queue visibility timeout controls eligibility for
redelivery, independently of the sweep interval.

## Check the build

Use Node.js 24+ and pnpm from the repository root. `pnpm check:edge` builds
Next.js and runs Wrangler in dry-run mode for both Workers. `pnpm build:edge`
only builds the app and generates the configurations under `apps/web/.edge`.
Keep secrets out of those files.

## Deploy

1. Create a dedicated Neon database. Set `DATABASE_URL` locally to its direct
   TLS connection string and run `pnpm admin migrate` with the schema owner.
   This installs the vendored [PGMQ SQL](https://github.com/pgmq/pgmq/blob/v1.13.1/INSTALLATION.md)
   and both queues. See [database operations](operations.md) for account linking
   and failure handling.
2. For [Hyperdrive with Neon](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/neon/),
   create a configuration using the direct database address and
   [disable query caching](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/).
   Export `HYPERDRIVE_ID` for every build and deployment. Each Worker opens
   and closes its database pool within the invocation.
3. Authenticate Wrangler. For the first deployment leave `STUDIO_HOST` unset
   and run `pnpm deploy:edge`. This deploys jobs first, then web. Both disable
   preview URLs and workers.dev. Without a configured hostname the web Worker
   rejects studio requests.
4. In the Cloudflare dashboard set the Worker secrets below. If you skipped
   Hyperdrive, set `DATABASE_URL` on **both** Workers using the Neon pooled TLS
   connection string. Keep the direct URL for migrations.

   | Worker | Secret | Value |
   | --- | --- | --- |
   | `bloatato-web` | `INSTAGRAM_APP_SECRET` | Meta app secret for POST signatures |
   | `bloatato-web` | `INSTAGRAM_VERIFY_TOKEN` | Random secret shared with the Meta webhook configuration |
   | `bloatato-jobs` | `INSTAGRAM_TOKENS` | JSON object mapping professional account IDs to access tokens |

5. **Before exposing the hostname**, protect the entire hostname with a
   [Cloudflare Access self-hosted application](https://developers.cloudflare.com/workers/configuration/cloudflare-access/).
   Allow only the designated administrators. Exempt only the exact
   `/api/instagram` path so Meta can verify and deliver events. The host check
   alone provides no authentication. Every admitted administrator can manage
   all profiles.
6. Set `STUDIO_HOST` to your protected hostname, such as `studio.example.org`,
   and run `pnpm deploy:edge` again. Retain this variable on subsequent deploys.
   Verify unauthenticated visitors cannot read `/api/studio`. After Access
   sign-in, `/api/health` should return HTTP 200 and the studio should load.
7. Create and link a test profile, then register
   `https://studio.example.org/api/instagram` on your actual hostname and
   subscribe to comments and messages. Verify a complete pricing conversation
   on a controlled account. Check the jobs Worker logs for delivery status.

The recovery schedule allows an idle Neon compute to suspend between passes.
Frequent health probes also query Neon and can prevent suspension.
