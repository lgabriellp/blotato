# Blotato

[Open the console](https://blotato.lgabriellp.com/) to build and preview an Instagram automation,
or [read the presentation](https://blotato.lgabriellp.com/presentation) to see how it works.

Start with the [end-to-end pricing story](docs/pricing_guide.md) or browse [all user stories](docs/console.md).

Each feature test starts from its document’s shared **Arrange**. Apply the
scenario’s own setup, then follow each **Act** and **Assert** in order.
Cases run independently. Use valid examples except for the specific input
being rejected, and keep the scenario ID in the test name.

## Architecture

| Workspace | Responsibilities |
| --- | --- |
| [apps/console](apps/console) | Next.js frontend, workflow editor, simulator and design system |
| [apps/api](apps/api) | Shared Hono routes for Node.js and Cloudflare Workers, Instagram webhook verification and health checks |
| [apps/worker](apps/worker) | Queue processing, outbound messages, reconciliation and expiration |
| [packages/contracts](packages/contracts) | Shared Zod schemas, types and validation |
| [packages/domain](packages/domain) | State transitions, workflow editing rules, simulation and approval |
| [packages/database](packages/database) | Kysely queries, migrations, PGMQ, conversation state and locking |
| [packages/instagram](packages/instagram) | Webhook normalization, Graph API client, delivery history and fake transport |
| [packages/admin](packages/admin) | Operator CLI for migrations, profiles, account linking and dead letters |
| [packages/infra](packages/infra) | Cloudflare build configuration, dry runs and deployment |
| [packages/qa](packages/qa) | Architecture tests, Biome boundary rules and deployment smoke checks |
| [packages/testing](packages/testing) | Shared pricing fixtures |

### Workspace boundaries

Each workspace lists its allowed direct `@blotato/*` dependencies in
`moon.yml` under `dependsOn`. An omitted list allows none. Use
`scope: development` for dependencies used only by tests, as in
[the console](apps/console/moon.yml). Vitest checks imports and
`package.json` declarations against Moon's graph during `pnpm test`.

Biome and the [GritQL rules](packages/qa/rules) enforce additional boundaries.

- Define request and settings schemas in `packages/contracts`. API and worker
  handlers use `schema.parse(...)` or `schema.safeParse(...)`. Keep Zod imports
  and schema composition such as `.pick()` and `.extend()` out of both apps.
- Keep SQL and query builders in `packages/database`. Use its public functions and
  `@blotato/database/fixtures` for integration test setup and assertions.
- Register one HTTP method per Hono route. Split GET and POST implementations
  even when they share a path. Keep shared checks in `.use()` middleware.
  Biome rejects `.all()`, method arrays and dynamic methods in `.on()`, and
  method dispatch inside API handlers.
- Let route and domain errors propagate. Hono's `api.onError` handles HTTP errors.
  Translate malformed input in `apps/api/src/request.ts`. Keep unexpected failures
  visible and preserve the cause when wrapping an error. Backend code must
  handle a failure explicitly before returning a fallback.
- Keep cleanup with the resource owner. Use `withDatabase` for a request or job,
  `withLocalDatabase` for a CLI command and `atomic` for a transaction. Routes
  borrow connections and leave cleanup to these helpers. The local server shares
  one connection across requests and jobs. Tests can manage isolated fixtures
  directly to exercise startup, shutdown and recovery.
- Keep recurring timers in `apps/worker/src/recovery.ts`. Use
  `AbortSignal.timeout` for request deadlines.
- Keep Instagram API endpoints and SDKs in `packages/instagram`. Workers use
  `instagramGraph` from `@blotato/instagram` for delivery and history lookups.
- Keep outbound HTTP in integration packages. The console can call `/api/` routes.
  App tests can call a loopback server, and the smoke script can contact the deployment.
- Keep Cloudflare service bindings, scheduled handlers and `waitUntil` in app edge entry points.
  Use [the infrastructure package](packages/infra/src/edge.ts) and CI for deployment tooling.
- Pass Hyperdrive bindings from edge entry points to `@blotato/database/connection`.
  Keep Neon clients, PostgreSQL connections and PGMQ operations in `packages/database`.
  Call `@blotato/database/queue` for queue operations.
- Read environment variables at entry points and in configuration. Pass settings to application code.
  Domain code stays independent of the database and network.
- Use public workspace exports for imports between workspaces. Packages cannot import apps.
  React belongs in `apps/console`.
- Export original names and shared type definitions. Rename imports locally, as in
  `import { actions as tenantActions } from '@blotato/database/fixtures'`, and use the alias in that file.

Use static ES module imports. Keep bindings `const` unless they change. When a
value depends on a condition, use a named function with early returns. Use
object properties for keyed choices. Biome and GritQL reject dynamic imports,
CommonJS, ternaries, `else` clauses and `switch` statements during `pnpm test`.

Define React components at module scope. Pass optional data or a visibility
prop to the child, as in `<CurrentTest test={test} />`.
Return `null` inside the child when the data is absent. Keep hooks above that
return. Biome flags both `ready && <Panel />` and `if (ready) return <Panel />`.
The same rule covers HTML and SVG elements rendered with `&&` or `||`.
Keep JSX props and child expressions to one `&&` or `||`. Give more complex
conditions a name or split them into early returns in the child.

### Request flow

The API accepts signed Instagram notifications and wakes a background
worker after the database commits. PostgreSQL owns conversation state and both
queues. The simulator shares the same transition function and never sends
an Instagram request.

```text
Admin → Next.js console → /api/console → saved and active definitions
Instagram → /api/instagram → PGMQ inbox → conversation → PGMQ outbox → Instagram
                                             ↑                          │
                                             └──── receipt or history ──┘
```

See [deployment](docs/deployment.md) for the Cloudflare and Neon setup,
[operations](docs/operations.md) for migrations, account linking and recovery,
and [queues](docs/queues.md) for the transaction boundaries.

### Repository conventions

Use the repository pattern for all database access. Keep repository modules
directly in [`packages/database/src`](packages/database/src). Group related
queries by responsibility, such as queue operations in [`queue.ts`](packages/database/src/queue.ts)
and administrative queries in [`admin.ts`](packages/database/src/admin.ts).
Reuse an existing repository method when multiple callers need the same query.

Keep each Kysely execution in a named function, with at most one direct
execution per function. Return `executeTakeFirstOrThrow()` directly from a
named query function or method. Await that function in the caller to process
the row. Inside `atomic()` call these functions with the same
transaction. Batch database lookups and writes outside loops and collection
callbacks. For example, `enqueueEvents` joins a webhook batch to live profiles
and current conversations before calling `pgmq.send_batch` in input order.

Biome catches inline executions in loops and transactions. The QA architecture
check follows repository calls through helpers and checks execution counts.
The worker may claim jobs sequentially and record individual delivery checks
under separate locks.

Always put the optional transaction last, after the method's other arguments.
For example, call `deliveryProfile(db, tenantId)` on the default connection
or `deliveryProfile(db, tenantId, trx)` inside a transaction. Use the shared
`Transaction` type, declare `trx?: Transaction` and run queries through
`trx ?? db`. Forward the same transaction to nested repository calls so
all operations share the caller's commit or rollback.

The [architecture test](packages/qa/test/architecture.test.ts) runs with
`pnpm test` and checks relative imports, module placement, transaction signatures, forwarding
and direct uses of the default connection inside transaction-aware methods.

## Run the console

Use Node.js 24+ and pnpm.

```sh
pnpm install
pnpm dev
```

This starts the Next.js console on port 3000 and the Node.js API on port
3001. Next.js forwards `/api/*` to the API. Set `API_PORT` before development
or before both `pnpm build` and `pnpm start` to change the API port.
The local API runs the worker in process so they share one PGlite connection.
On Cloudflare, each app runs in a separate Worker.

To run one project, use `pnpm --dir apps/console dev` or
`pnpm --dir apps/api dev`. Use `pnpm --dir apps/worker test` to exercise
background processing offline.

Open [the local console](http://127.0.0.1:3000). The first visit in each browser opens
the presentation. Select **Skip to console** on the first slide or **Console** between the arrows on later slides.
The sidebar links to **Presentation** and **Design system** at any time.
On the [hosted console](https://blotato.lgabriellp.com/), the
[presentation](https://blotato.lgabriellp.com/presentation) includes an **Open design system**
button just before the testing architecture section. The [live design system](https://blotato.lgabriellp.com/design-system)
uses the console’s React components with sample data so you can try the editor and simulator without changing saved workflows.

Create a profile with a
sample Instagram username, then create an automation. Enter an automation
name and choose **Comment received** or **DM received** under **Interaction type**.
Enter a keyword for comments. DM keywords are optional. **Send comment**
requires reply text. A comment can also prompt a DM alone.
Choose **Add action**. The new card is selected and **Action type** receives
focus. Choosing a type moves the cursor to the message. New automations start disabled.
Select **Action type** to change a task in place. Its icon updates in every
card that references it. Check any follow-ups for compatibility before saving.

An automation defines the rules. A **conversation** is one person’s exchange
with that automation, from the first matching comment or DM through the last
reply. A public comment and the DMs that follow can be part of the same
conversation. Anyone can start one with a matching comment or DM, whether or not
they follow the account. Each profile can have one active conversation per person.

Each automation has exactly one **When** and a single sequence of steps.
An **interaction** is a comment or DM that starts or continues a conversation.
Use a separate automation for each starting interaction. Select an interaction
to change its type or keyword. Removing the first interaction leaves the **When**
card in place.
Choose **Add action** to add a response or **Add interaction** to wait for
another comment or DM from the same person. Choose an interaction type
before adding its first action.
For DMs, turn on **Contains email** to wait for an address anywhere in the reply, including
in a sentence. A reply can also require a keyword. With both filters off,
any nonempty reply continues the conversation. Set **Days to wait for a reply**
to a whole number from 1 through 365. The default is seven. Each prompt
uses the window saved when its conversation began.
Adding to a group that already waits for a reply inserts the action
before the last action so the wait stays attached to that action.
Use the trash icon beside an action or in a card header to review and
confirm removal in the diagram.
Removing a When card removes the entire sequence. Removing an After card keeps
the preceding action and removes its follow-ups. You can leave an interaction
empty while editing. The diagram flags it until you add an action or remove
the interaction. Each interaction needs at least one action to save.

Choose **Save** to open the Instagram sandbox. Each preview gives you a random
guest username. **You’re playing as @username** shows whose comments and DMs
you’re sending. A hint beside the next action explains what to type and
when to switch between the post and direct messages. If a message doesn't
match, follow the hint and try again. Only matching messages
count toward the test. Open **See what happened** to see which messages matched,
the replies sent and what the automation needs next. **Start over** begins a
new test with a new guest username. **Change** lets you start a test with a
username you choose. A conversation starts only when the first rule matches.
Open **Conversations** to see the selected profile’s latest 100 live conversations.
Select **Include test conversations** to add up to 100 recent sandbox sessions,
including attempts that didn’t start a conversation. The **Test** label marks
these rows. Filter by automation and status, then expand a row to see its timeline.
Use sample details because the console shows the test username.
After the final reply, choose **Approve this version**.
The API checks the simulation against the saved revision. Approval returns
you to **Automations**, where you can enable the revision separately.

Choose **Preview** on an approved automation to test the saved version again.
This works while enabled or disabled and leaves approval and live settings
unchanged. Choose **Edit** in the preview or use the pencil on the automation
card to make changes. Saving edits to an enabled automation keeps the previous
sequence active until you enable the edits or turn the automation off.
The editor shows the most recent activation date in your local time zone.
Saving or approving edits preserves that date. Enabling a replacement or
turning the workflow back on records a new date.

Enabling a replacement affects new conversations only. Existing conversations
finish on their original version. Disabling an automation cancels all
open conversations across versions, including waits and pending sends.
Enabling it again only affects new events. **Archive**
also cancels running conversations and keeps the definition read-only
under **Archived**. Automations cannot be deleted. A request already sent
to Instagram cannot be recalled.

The editor warns when another rule for the same profile and event uses the
same keyword or one keyword contains the other. The simulator also checks
the sample text for matches with other keywords. Warnings are advisory.
Only the earliest enabled matching automation can start. Ties use creation
time, then automation ID. If the winner has reached its limit, record the
interaction with `denied_reason = 'conversation_limit'` and skip all matching rules.

Leave **Max conversations per person** blank for unlimited conversations
(`maxConversationsPerPerson: null`). To remove a saved limit, select **Set to unlimited**
and save. Approve and enable the new version to apply the change. A positive whole number limits each person
across all versions of this automation on the profile. Even failed, expired and
cancelled conversations count. Test messages, replies, retries and blocked or
unmatched messages do not use up the limit.

## Interactions and actions

| Interaction | Starts the automation when |
| --- | --- |
| Comment received | A comment on any post contains the keyword |
| DM received | An incoming DM matches the optional keyword and email filters |

| Action | Behavior |
| --- | --- |
| Send comment | Reply publicly to the triggering comment |
| Send DM | Send a private message, with any links included in the message text |

The order of `draft_config.steps` defines the conversation. Only the first interaction
starts a conversation. Later interactions match replies in that same conversation.
Removing an action keeps its siblings. Removing a question also removes
the wait and all subsequent steps that depend on its answer.

```json
{
  "name": "Pricing",
  "cover": 1,
  "maxConversationsPerPerson": null,
  "replyDays": 7,
  "steps": [
    { "kind": "trigger", "type": "comment.received", "keyword": "pricing" },
    { "kind": "action", "type": "comment.send", "text": "Sent you a DM!" },
    { "kind": "action", "type": "dm.send", "text": "What's your email?" },
    { "kind": "trigger", "type": "dm.received", "containsEmail": true },
    { "kind": "action", "type": "dm.send", "text": "Here's your pricing guide: https://example.org/pricing" }
  ]
}
```

Each matching comment allows one initial private reply. A DM interaction allows
consecutive private messages. Public replies target the most recent matching
comment and require a comment earlier in the conversation.

Each conversation stores a snapshot of the active steps and a zero-based
`step_index`. Only that step is pending. A matching incoming event or a
successful send receipt advances it by one. An index at the end means
the conversation is complete. The database update checks the expected position,
so two workers completing the same step cannot skip the next one.
The simulator uses the same rules with synthetic receipts.

### Architecture decisions

| # | Decision | Trade-off |
| --- | --- | --- |
| 1 | Retry confirmed transient rejections up to three times with exponential backoff and jitter. | The delay is a minimum. Delivery needs a worker invocation after it elapses. |
| 2 | Record exhausted transient failures as dead letters for manual recovery. | Resolution records the operator’s decision and leaves the failed conversation closed. |
| 3 | Record a conversation limit denial and skip the remaining matches. | Lower-priority rules can stay idle. |
| 4 | Each version defines its reply window. | Unanswered conversations occupy the person’s slot until expiration. |
| 5 | Disable or archive to cancel every open version. | An in-flight request may still reach Instagram. |
| 5.1, 11 | Snapshot steps, revision and reply window on start. Let previous versions finish after replacement. | Extra storage preserves the contract with each person. |
| 6 | Use 30-second visibility for both PGMQ queues and 15-second HTTP request timeouts. | Recovery still depends on polling and checking delivery state. |
| 7 | Lock the profile and person pair for each transition. | Different people can proceed independently while profile administration waits for a short shared lock. |
| 8 | Process in lock acquisition order. Check prompt time and explicit reply references. Defer early replies against their original conversation and step. | No global ordering buffer. Late or unrelated input cannot move a newer prompt. |
| 9 | Omit a separate rate limiter at this scale. | Confirmed throttling uses the retry budget. |
| 10 | Keep interaction metadata, conversations and delivery records without scheduled pruning. | History grows over time. The inbox temporarily holds message text until consumption. |
| 12 | Recheck uncertain sends automatically while the conversation is open, without manual escalation. | An unresolved send without a deadline can block a person indefinitely. |
| 13 | Emit structured logs and expose database and queue readiness at `GET /api/health`. | The endpoint never contacts Instagram. |
| 14 | Deploy separate console, API and background Workers, with immediate wakeups and a 15-minute recovery sweep. | If an immediate wakeup fails, work can wait until the next sweep. |

### Conversation rules

The [runtime](packages/database/src/runtime.ts) processes verified, normalized events.
It stores the interaction key so redelivery cannot replay a conversation. A shared
profile lock coordinates with activation and cancellation. A transaction-scoped
advisory lock serializes each person’s transitions. A partial unique index allows one open
conversation per profile and person, including pending sends. Competing starts
are recorded and denied. A matching DM or comment can advance the open conversation.
Email validation happens in memory. The inbox holds the normalized event,
including its text, until it is acknowledged. Interaction records and logs
omit message text and extracted addresses.
If a malformed job reaches the inbox, the worker moves it to the PGMQ
archive so other profiles can continue. The archive retains the original
job payload, including any message text.
DMs with a missing timestamp or malformed reply reference are rejected.
Events timestamped before the latest prompt attempt cannot advance the conversation.
Comments without a timestamp use processing order. An invalid reply leaves
the wait open. Waits expire according to the version snapshot. Deadlines
are checked on new messages and during recovery. An idle installation can also call
`expireWaits` to mark overdue rows.

Each send has one record per conversation and step. Attempts use the original
message and recipient from the conversation snapshot. A confirmed transient
failure allows three retries after the first attempt. A permanent rejection
or exhausted retry budget fails the conversation. A lost or ambiguous receipt blocks
automatic resending. A DM receipt must identify the intended contact. Each
profile can use a receipt ID for only one action. Completed, failed, expired and cancelled conversations stay
closed. Restarting a sandbox simulation never replays a stored conversation.

### Recovering interrupted sends

The [reconciliation decision and validation](docs/delivery.md#reconciliation-decision-and-validation)
cover the local test results, restart check and remaining live Instagram checks.

Set `INSTAGRAM_TOKENS` to a server-side JSON object mapping professional
account IDs to access tokens for sending and checking deliveries. For
history-only access use `INSTAGRAM_HISTORY_TOKENS`. Keep tokens secret.

The [recovery pass](apps/worker/src/jobs.ts) runs on a 15-minute schedule.
The local API also runs it at startup when tokens are configured. Each pass checks
up to 20 unresolved actions per account. A `sending` or `unknown` action
becomes eligible one minute after its most recent attempt. History reads
run outside the database transaction.

For a public reply the worker checks the [original comment's replies](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-comment/replies).
For either kind of DM it looks up the [contact's conversation](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/conversations-api)
and verifies the sender and recipient. It compares the exact saved text
and the first minute after the attempt, allowing whole-second timestamps.
One matching, unused Instagram ID lets the worker record `result_id`,
advance the step and schedule the next action atomically. A recovered
prompt keeps its original deadline. An identical manual send in the same
window can be indistinguishable from the automated send.

The worker stores `history_checked_at` and `history_status` on the action.
Outcomes other than `matched` leave delivery `unknown` and allow another
history check after five minutes. There is no cap on checks while the
conversation remains open. These checks never resend a message or hand it
off for manual review.

| Outcome | Meaning |
| --- | --- |
| `not_found` | No matching item was visible. This cannot prove non-delivery. |
| `ambiguous` | Multiple items matched or the ID was already used. |
| `incomplete` | History did not cover the attempt window or the attempt time was missing. |
| `unavailable` | The history request failed or its response was invalid. |

Instagram limits DM details to the latest 20 messages. Comment lookups
stop after ten pages. Unresolved sends can hold a conversation open until
reconciliation, expiration, deactivation or archival. A confirmed history match schedules the
next action transactionally, just like a direct receipt.

### Database

Kysely applies pending [numbered TypeScript migrations](packages/database/src/migrations)
in order when PGlite opens or the PostgreSQL deployment starts. The baseline creates
the conversation schema on a fresh install and verifies existing installations in place.
All eight application tables have `created_at` and `updated_at`.
The database preserves the creation time and stamps each update.

| Table | Stored information |
| --- | --- |
| `tenants` | Profile and unique Instagram account ID. Unlinked profiles can use the simulator. |
| `automations` | `draft_config` and `revision` hold the editable definition. Activation copies both to `active_config` and `active_revision`. |
| `conversations` | Starting interaction, optional `sandbox_session_id`, latest follow-up `last_comment_id`, `contact_id`, `automation_revision`, `reply_days`, steps, `step_index`, `status`, `expires_at` and `finished_at`. |
| `interactions` | `tenant_id`, `event_type`, `event_id`, `contact_id`, source timestamp, `outcome`, optional `conversation_id`, evaluated `step_index` and `denied_reason` when blocked. |
| `actions` | One delivery per conversation and action step. `attempted_at` records the first attempt and `retried_at` the latest retry. Only an accepted delivery has a `result_id`. |
| `sandbox_sessions` | Source profile, saved automation revision and test username. A test can exist before any message matches. |
| `sandbox_events` | One attempt per test message with the session, event type, step, queue status and outcome. A trigger copies the outcome from the corresponding sandbox interaction. |
| `dead_letters` | Exhausted action key, attempt count, failure reason and optional resolution timestamp. |

Approval sets `approved_at` for the current revision. Editing clears it.
An automation runs while `enabled_at` is set. Disabling or archiving moves
that date to `last_enabled_at`, clears the active definition and revision,
and cancels open conversations. Setting
`archived_at` makes the automation permanently read-only.

Each conversation references its automation and opening interaction on the
same profile. The interaction that matched the first rule and all subsequent
replies record the conversation ID in the same transaction as the state change.
An unmatched opening attempt has no conversation ID. Both in-flight prompts
and reply waits use `expires_at`. A confirmed prompt starts a fresh timeout
using the conversation’s `reply_days`.

Call `linkInstagramAccount` after verifying ownership. The account ID is
immutable and stored only on the profile. `receiveEvent` uses it to find
the profile.

## Validation

The editor, design system and API share Zod schemas in
`packages/contracts/src/model.ts`. The API rechecks the stored workflow before
approval and activation.

| Operation | Checks |
| --- | --- |
| Create or edit a profile | Nonblank name up to 60 characters and a unique username up to 30 characters after removing the optional @ and lowercasing |
| Save an automation | Name up to 80 characters, valid color, one When, a keyword for comments, and at least one action per interaction |
| Connect steps | An action follows each interaction. Either interaction type can follow a completed action. Every message has text. |
| Approve | One complete test conversation for the saved revision, with exactly one valid input for each interaction |
| Enable | Current revision approved and valid. Overlapping interactions produce warnings |
| Edit or archive an automation | Matching profile, automation ID and revision. Stale requests leave the newer revision intact |

The console posts each sandbox message to `/api/sandbox`. The server signs a
synthetic Instagram payload with a single-use key and passes it through the webhook
handler. Each test uses an isolated copy of the saved workflow on an
internal test profile. The worker processes real inbox and outbox jobs and records
synthetic delivery receipts. It never contacts Instagram for sandbox tests.
The inbox holds incoming messages until processing. The sandbox retains workflow
snapshots, test handles, times and outcomes without storing the incoming message
body. Approval rechecks matching inputs against the original saved revision.
Each POST uses a stable `session_id` and a fresh `event_id` per message. Reuse
the event ID to retry that exact message, even after later inputs. A hash
of the event ID, step, type and text lets the server reject changed retries.
An expired conversation has a null next index and requires a new session.
The returned `conversation_id` is null
until the first match. Filter `GET /api/sandbox?tenant_id=…` by
`conversation_id` or `session_id` to retrieve one timeline.
`GET /api/conversations?tenant_id=…` lists live timelines for the selected
profile. Add `&include_tests=true` to include tests. Live timelines show
rule matches, automated replies and delivery status without exposing contact
IDs or incoming message text.
The standalone design system uses in-memory examples.

By default the local API stores data in `apps/api/.data/` using Kysely and PGlite.
Only one process may open that directory at a time. Keep the existing directory
to upgrade profiles, automations, conversations and queued work in place.
Set `PGLITE_DIR` to an absolute path for another local database, or see
[PostgreSQL upgrades](docs/operations.md#migrate-postgresql). The console and its API have no built-in
authentication. The configured public deployment lets visitors manage all profiles
and automations. [Smoke checks](docs/deployment.md#post-deployment-checks) use
a protected drain endpoint and a dedicated test profile that never contacts Meta.
Each profile maps to a tenant in the database. A profile that owns any
automations, including archived ones, cannot be deleted.

## Design system

Open [docs/design-system.html](docs/design-system.html) directly in a browser.
The catalog starts with Automations and Profiles, then follows the workflow
from editing through approval. The **Edit automation** group breaks the
editor into its header, name and color controls, canvas, and individual
interaction, action, and reply settings. Each settings example has a live miniature.
Browse the catalog or search by name in the left drawer. Press
Enter to jump to the first match. On small screens, choose **Browse components**
to open the drawer. Screen examples use the same React components as the
console and have independent sample data. **Copy name** copies the displayed
component name. **Reset** restores one interactive example. In **Interaction
cards**, changing an interaction or action also updates the miniature above the editor.
Run `pnpm design-system` after editing the UI to regenerate the file.

## Checks

Write repository scripts in TypeScript and include them in the owning
workspace's type check. Keep workflow steps and package commands short.
Put scripting logic in a TypeScript entry point and run it with Node.js.

```sh
pnpm test
```

`pnpm test` checks formatting, lint rules and import order with Biome, type-checks
every workspace, then runs the Vitest suites concurrently through Moon.
Use `pnpm check:fix` for safe fixes. Regenerate the excluded design system HTML
after formatting its sources.

All backend integration tests use PGlite with the application migrations.
The queue tests run the bundled PGMQ functions. Restart tests use temporary
on-disk databases. No PostgreSQL server or database URL is required.
The suite also runs the
[deployment smoke script](packages/qa/src/smoke.ts) offline.
Run just that test with `pnpm --dir apps/console exec vitest run test/smoke.test.tsx`.

### Pull request upgrades

Each PR must work on an installation of its target branch. For each database
change, add the next numbered TypeScript file in
[`src/migrations/`](packages/database/src/migrations) and register it in
[`migrate.ts`](packages/database/src/migrate.ts). Leave released migrations
unchanged. Use Kysely's Schema API for tables, columns, constraints and
indexes, and the query builder for backfills. Keep PostgreSQL-specific
operations such as triggers, locks and PGMQ setup in SQL.
Any new database view needs an explicit design decision.

Follow **expand–contract** for schema, stored data and queue formats.

1. **Expand** before deployment. Add the columns or tables the new Workers
   need and backfill existing data as needed. Test both versions against
   the expanded schema. As readers and writers switch over, preserve pending
   work, retry timing and delivery receipts.
2. **Contract** in a later migration. Drop unused columns, tables, constraints
   or message fields once the new Workers are live, older versions have
   retired, old messages have been handled and the rollback window has closed.

Run `pnpm --dir packages/database test:upgrade origin/main` with the latest
target revision available locally. For a stacked PR, substitute its base branch.
CI builds an isolated database from the PR base commit and applies the proposed
migration twice. Describe any rollout constraints in the PR.

### Writing tests

Run tests sequentially within each file. To exercise a race, start the
competing operations in one scenario and assert their combined outcome.
Vitest can still run separate files in parallel.

Put each exported `TestEnv` class in its own `*.test-env.ts` or
`*.test-env.tsx` file alongside its tests. Keep database, client and mock
details there. Each test starts with a fresh environment. Use setup methods,
name the action and channel, then assert against read-only getters. Pass one
options object when a method needs inputs. Generate fresh values per call
and pass shared values explicitly for retries, duplicates and related inputs.

Keep the scenario in the test. Setup can create an account, save a revision
or activate an automation. Show the comments, DMs, queue deliveries and
retries in the test body or a sequence defined beside the tests. Use the
same named step indexes in API responses, delivery records and UI history.

Use the shortest automation that can expose the bug. A queue backlog needs
only a profile. A public reply retry needs a comment and one reply. Add a
second action when checking that a receipt schedules it, and a waiting step
when checking how the next input is handled.

Cover the successful path in the simplest test. Each later test creates
its own data and skips setup assertions that its outcome already proves.
Before a failure or retry, check any prerequisite needed to rule out a
false positive, such as a stored receipt or an unmatched DM.

Group conversation tests by automation in a `describe` block. Start with the
simplest interaction. Use `defineSteps` to build the automation and its typed
`stepNames` index map from the same ordered definition. Give repeated prompts
distinct names. `stepNames.completed` is the index just past the last step.

Define the steps, approval example and any reusable interactions in the test
suite. `setupAutomation` activates the supplied definition. Use
`receiveComment` or `receiveDm` for individual inputs, or pass a sequence to
`performInteractions`. The worker processes automatic replies between inputs.
In conversation progression tests, check the saved index after every input
with `getStepIndexes()`. In queue tests, check only the state relevant to
the job under test.

```ts
function commentThenEmail({ keyword }: { keyword: Keyword }) {
  return [{ comment: keyword }, { dm: random.email() }]
}

describe('comment → ask for email by DM → receive email → send link', () => {
  const { steps, stepNames } = defineSteps({
    receiveComment: trigger,
    askForEmailDm: dm,
    waitForEmailDm: wait,
    sendLinkDm: link,
  })

  test('a valid email DM completes the conversation', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(keywordAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()

    await env.performInteractions({ automation, interactions: commentThenEmail({ keyword }) })

    expect(env.getStepIndexes()).toEqual([stepNames.waitForEmailDm, stepNames.completed])
  })
})
```

- [Conversation behavior](apps/worker/test/conversation.test.ts) checks the
  persisted index before and after each comment or DM, once the worker has
  processed all automatic replies. Use `toBeUndefined()` before creation.
  A previous result can serve as the next precondition. For a replay, check
  the unchanged index and that no additional message was sent.
- [Conversation processing](packages/database/test/conversation-processing.test.ts)
  covers claims, receipts, and deferred messages for each automation.
- [Queue tests](apps/api/test/queues.test.ts) cover webhook intake, delivery,
  retries, and worker restarts.
- [Sandbox](apps/api/test/sandbox.test.ts) covers previews, session ownership,
  history, and repeated or delayed messages.

Keep a feature’s success and failure cases together. Group them by automation
and behavior, starting with the simplest interaction. A scenario ID helps
track a regression without giving it a separate suite.

The architecture suite checks all test environments for interactions hidden
in setup methods and flags literal step indexes in test cases. It also
requires named index assertions around actions in `conversation.test.ts`
and `*.conversation.test.ts` files.

Methods take zero arguments or one options object. Generate fresh inputs
inside each call with `random` from `@blotato/testing/random`. For example,
`sendDm({ eventId = random.eventId() }: { eventId?: EventId } = {})`
creates a distinct event by default. Use the exported `EventId`, `ContactId`,
`Username`, `Keyword` and `Email` types for those inputs. Pass a named value or
a returned message explicitly when the scenario needs the same data twice.
Keep meaningful boundaries, protocol constants and malformed examples literal.

Biome flags missing environments, ambiguous channel names, assertions in
helpers and direct randomness. The QA suite checks file ownership, method
signatures, common fixed or cached inputs, and the action and assertions in
each scenario. Run `pnpm --dir packages/qa test` to check these conventions.

## Instagram adapter

`instagramEvents` accepts a verified webhook payload and extracts text comments
and DMs as `comment.received` and `dm.received`. The [webhook handler](apps/api/src/webhook.ts) verifies [Meta’s payload
signature](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/)
against the raw request body before parsing it. The runtime deduplicates by tenant, event type and event ID.
The normalized `eventId` is the comment ID or the
DM's message ID. Each conversation keeps its starting `event_id` even when a
later DM advances it. Each `instagramGraph(accountId, accessToken)` client handles
one professional account. Tests can pass a third argument to replace `fetch`.

The Vitest suite injects a [fake transport](packages/instagram/src/fake-instagram.ts)
from `@blotato/instagram/testing`. API queue tests record accepted requests in
[PGlite](packages/database/src/graph-fixture.ts). Instagram unit tests use an in-memory store.
Both stores isolate deliveries and enforce one private reply per comment within each tenant.

See the [PGMQ decision and queue comparison](docs/queues.md).

## AI usage disclosure

The project owner defined the pricing journey and the rules for approval,
overlapping triggers, repeat conversations, version changes and cancellation. They
selected the PostgreSQL and PGMQ design. Codex assisted with design alternatives,
implementation, interface revisions, documentation and automated testing.
Live Instagram and hosted infrastructure checks require separate validation.
