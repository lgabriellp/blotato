# PGMQ for the inbox and outbox

**Accepted.** Use two PGMQ queues in the same PostgreSQL database as the
conversation engine. Each event has one handler, and each send can be recovered
independently. Separate queues let intake continue while Instagram delivery
is slow. Both share the database's capacity.

- The **inbox** receives verified Instagram comments and DMs. Acknowledge
  the webhook only after the enqueue transaction commits.
- The **outbox** carries one action reference per send, identified by
  `tenant_id`, `conversation_id`, `step_index` and the prior attempt count. Enqueue it in the same
  transaction that creates the pending action.

The [baseline migration](../packages/database/src/migrations/001_baseline.ts) installs the
[PGMQ 1.13.1 SQL distribution](https://github.com/pgmq/pgmq/blob/v1.13.1/pgmq-extension/sql/pgmq.sql)
when PGMQ is absent. The SQL and its [license](../packages/database/vendor/pgmq/LICENSE)
are bundled for offline PGlite tests and PostgreSQL installations. Upgrades
require an explicit migration. The application tables own deduplication,
attempt counts and delivery status across redeliveries.

## Alternatives considered

| Decision | [PGMQ](https://pgmq.github.io/pgmq/latest/) | [PgQue](https://pgque.dev/docs/concepts/) |
| --- | --- | --- |
| Distribution | Workers compete for individual messages. | Independent subscribers each read the stream using a cursor. |
| Completion | Delete or archive each message after processing. | Acknowledge a complete batch. A crash before acknowledgment can replay the batch. |
| Recovery | An unacknowledged message becomes visible again after its timeout. Use read counts and an application retry policy to limit attempts. | Use per-event negative acknowledgments for delayed retry and a built-in dead-letter queue. |
| Operations | Standard queues require no background worker. | A ticker makes committed events visible. Schedule it and queue maintenance. |
| Offline tests | Run the bundled SQL in PGlite and exercise both queues. | Validate the SQL installer in PGlite and advance ticks explicitly across committed transactions. |

## Visibility and retries

Both queues use a **30-second visibility timeout**. If processing stalls,
another worker can read the message after that interval. The worker checks
the stored interaction or action before doing any work. A queue read does
not count as an Instagram send attempt.

After a confirmed transient failure, schedule up to three retries with
exponential backoff and jitter. Reuse the original action and payload.
When retries run out, persist the failure as a dead letter with its action
reference, attempt count and failure reason for investigation and manual
recovery. For a lost receipt, keep checking delivery history while the conversation
is open. An uncertain delivery never enters the manual recovery queue.

## Processing one reply

Include `tenant_id` in each queue message and scope database lookups and
deduplication keys to that tenant. Serialize routing and state changes
on the pair `(tenant_id, contact_id)` so different people messaging the same
profile can make progress independently. Release the lock before network calls.

Each automation has one entry trigger. The interaction table deduplicates events
by `tenant_id`, `event_type` and `event_id`. Each profile allows one open
conversation per person. Record competing events without scheduling another conversation.
When idle, check the earliest enabled match against its optional conversation limit per person.
If the limit is exhausted, record `conversation_limit` on the interaction and
acknowledge the inbox message in the same transaction. Skip all later
matches and enqueue no action.
Only a qualifying reply can resume an open conversation. If the prompt is still being sent,
defer processing the comment or DM until its delivery outcome is known. Each conversation has an
immutable step sequence and one pending step. The worker must supply the expected
`step_index` on completion. Only a successful update permits scheduling the next
step. A pending trigger waits for input without scheduling a send.

The [queue workers](../apps/worker/src/jobs.ts) use these transactions.

1. The inbox worker reads a message, inserts its unique interaction key, advances
   the conversation, enqueues the action ID, and deletes the inbox message in one
   short transaction. A duplicate only needs its queue message removed.
2. The outbox worker claims the pending action and records the attempt number.
   It commits before making the Instagram request. Redelivery alone cannot
   authorize another send.
3. After Instagram accepts the request, the worker checks the attempt number,
   records the receipt, advances the conversation, enqueues any next action and
   deletes the outbox message in one transaction.

## Reconciliation after an interrupted send

The [reconciliation decision and validation](delivery.md#reconciliation-decision-and-validation)
cover the implemented history worker.
If the worker loses the response, queue redelivery cannot tell us whether
Instagram accepted the send. Never retry an ambiguous outcome automatically.
The [history worker](../README.md#recovering-interrupted-sends) checks the
original comment thread or contact conversation after an interrupted attempt.
Only a unique match advances the conversation. The next action is enqueued
in that same transaction, just as for a direct receipt.
A queue redelivery cannot reopen a closed conversation. Enabling a replacement lets
existing conversations finish with their original steps and reply timeout. Disabling
or archiving cancels pending work across versions and prevents late receipts
from advancing it.

## When to reconsider the queue

Reconsider PgQue if independent consumers such as analytics and audit need
their own progress through the same stream. Its [batch processing and retry
rules](https://pgque.dev/docs/reference/) suit that workload. PGlite provides a
[single connection](https://pglite.dev/docs/pglite-socket), so local tests
cannot establish how competing PostgreSQL sessions behave under contention.
