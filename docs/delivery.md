# Delivery and recovery

As a follower, I want my reply to continue my conversation once, even if delivery is interrupted.

**Arrange** For each scenario, Nora enables Pricing on North.

1. Match any comment containing “pricing” and reply “Sent you a DM!”
2. Ask the commenter “What's your email?” by DM.
3. Wait up to seven days for that follower to reply with a valid email.
4. Send <https://example.org/pricing> in the same conversation.

## DEL-01 Receive the same comment twice

**Act** Mia comments “pricing” once.

**Arrange** Instagram delivers that same comment twice.

**Assert** Mia gets one public reply and one email request.

## DEL-02 Receive the same reply twice

**Arrange** Mia has received the email request.

**Act** Mia replies “mia@example.org” once.

**Arrange** Instagram delivers that reply twice.

**Assert** Mia receives the guide exactly once.

## DEL-03 Keep simultaneous conversations separate

**Act** Mia and Leo each comment “pricing” on the same post.

**Assert** Each receives one public reply and one private question.

**Act** Leo replies “leo@example.org”.

**Assert** Only Leo receives the guide.

**Act** Mia replies “mia@example.org”.

**Assert** Mia receives her own guide. Leo receives nothing further.

## DEL-04 Ignore a reply to a different message

**Arrange** Mia has received the email request.

**Act** Mia replies “mia@example.org” to an unrelated DM from North.

**Assert** Pricing keeps waiting.

**Act** Mia replies “mia@example.org” to the pricing question.

**Assert** She receives one guide.

## DEL-05 Resume after an interruption

**Act** Mia comments “pricing”.

**Assert** She receives the public reply.

**Arrange** Delivery pauses before the private question is sent, then resumes.

**Assert** Mia receives the question once. The public reply is not repeated.

**Act** Mia replies “mia@example.org”.

**Assert** She receives one guide.

## DEL-06 Recover from a temporary rejection

**Arrange** Mia has received the email request.

**Act** Mia replies “mia@example.org”.

**Arrange** Instagram rejects delivery of the guide temporarily, then accepts the next attempt.

**Assert** Mia receives the guide once without repeating her email.

## DEL-07 Stop after a permanent rejection

**Act** Mia comments “pricing”.

**Assert** Her comment receives the public reply.

**Arrange** Instagram permanently rejects the private question.

**Assert** No private question or guide reaches Mia. The public reply is not repeated.

## DEL-08 Avoid resending an unconfirmed delivery

**Arrange** Mia has received the email request.

**Act** Mia replies “mia@example.org”.

**Arrange** Instagram delivers the guide but its confirmation is lost.

**Assert** Mia receives a single guide. The automation does not resend it automatically.

**Act** The worker finds one matching guide in Mia’s conversation after the send was interrupted.

**Assert** Pricing records the original message ID and completes the run. The attempt count stays at one.

## DEL-09 Finish a conversation under its original rules

**Arrange** Mia is waiting to answer the email question.

**Act** Nora enables a replacement that changes only the link to <https://example.org/new-pricing>.

**Assert** New conversations use the replacement. Mia’s original conversation stays open.

**Act** Mia replies “mia@example.org”.

**Assert** Mia receives the original guide at <https://example.org/pricing>.

**Act** Leo comments “pricing”.

**Assert** Leo receives the public reply and private question.

**Act** Leo replies “leo@example.org”.

**Assert** Leo receives only <https://example.org/new-pricing>.

## DEL-10 Give a pending reply priority

**Arrange** Nora also enables Welcome, which answers any new DM with “Hello!” Mia has received the pricing question.

**Act** Mia replies “Just the guide, please”.

**Assert** Pricing keeps waiting. Welcome stays silent.

**Act** Mia replies “mia@example.org”.

**Assert** She receives the guide without a welcome message.

**Act** Mia sends a new DM saying “Hi”.

**Assert** She receives “Hello!” once.

## DEL-11 Recover a public reply and a private prompt

**Arrange** Instagram publishes North’s reply to Mia’s pricing comment. The worker stops before saving the reply ID.

**Act** After one minute, the history worker finds one matching reply by North under Mia’s original comment.

**Assert** Pricing records the reply ID and schedules the private question once. It does not post another comment.

**Arrange** North sends the question, but the confirmation is lost.

**Act** The worker finds the question from North to Mia in their DM history.

**Assert** Pricing saves that message ID and keeps the original reply deadline. Mia can reply directly to the recovered question and receive the guide once.

## DEL-12 Leave uncertain deliveries unresolved

**Arrange** North attempted to send the guide. History is unavailable, incomplete, empty, contains two matching messages, or returns an ID already used by another action.

**Act** The worker checks the conversation.

**Assert** The action stays `unknown`. The worker records the lookup outcome, leaves the step in place and sends nothing. Another history check is eligible after five minutes.

**Act** A later check finds a single matching message with an unused ID.

**Assert** Pricing completes the same action without increasing its send count.

## DEL-13 Ignore a stale history result

**Arrange** The worker is reading Instagram history when another worker confirms the send, the original receipt arrives, or Nora disables Pricing.

**Act** The history lookup returns a match.

**Assert** A confirmed step advances only once. A cancelled conversation stays closed.

## DEL-14 Accept a reply before the question is confirmed

**Arrange** Mia sees the email question before Instagram confirms its delivery.

**Act** Mia replies “mia@example.org”.

**Assert** Pricing waits for confirmation.

**Act** Instagram confirms the question.

**Assert** Mia receives the guide once without repeating her email.

## DEL-15 Cancel before the question is confirmed

**Arrange** Mia replies “mia@example.org” before Instagram confirms the question.

**Act** Nora disables Pricing. Instagram then confirms the question.

**Assert** Mia’s reply stays recorded. The conversation stays closed and no guide is sent.

## DEL-16 Stop after four confirmed temporary rejections

**Act** Mia comments “pricing”.

**Arrange** Instagram temporarily rejects the public reply and all three delayed retries.

**Assert** Mia receives no reply or question. The operator sees one failed delivery for review.

**Act** The operator marks the failure resolved.

**Assert** The conversation stays closed and no message is resent.

## DEL-17 Process only the selected test profile

**Arrange** Nora enables Pricing on a test profile. A live profile has pending work.

**Act** Nora processes the test profile’s repeated copies of Mia’s “pricing” comment.

**Assert** The test profile records one simulated public reply and one private question.

**Act** Mia replies “mia@example.org” and Nora processes the test profile again.

**Assert** The guide is simulated once. The live profile’s work is still pending.

**Act** A delayed test interaction is queued.

**Assert** The check reports unfinished work until the interaction can be processed.

## DEL-18 Keep simulated delivery and recovery offline

**Arrange** A test profile has an interrupted delivery and credentials are available.

**Act** A second follower requests pricing and scheduled recovery runs.

**Assert** The second follower’s replies are simulated. No delivery or history request reaches Meta.

## Reconciliation decision and validation

**Accepted and validated locally on 2026-12-18.** An interrupted send may already be visible to Mia. Check the original comment thread or DM conversation before advancing. A queue redelivery or an empty history response cannot establish that another send is safe.

The [matching rules](../README.md#recovering-interrupted-sends) require the correct account and destination, exact text, the attempt window and one unused Instagram ID. A matching manual send in the same window can still look identical.

| Evidence | Result |
| --- | --- |
| [Instagram history tests](../packages/instagram/test/history.test.ts) | Four passed. Covered paginated replies, wrong authors and recipients, time and text mismatches, duplicate matches and truncated history. |
| [Execution tests](../packages/database/test/console.test.ts) | Three focused tests passed. Covered DEL-08 and DEL-11 through DEL-13 with PGlite and simulated Instagram responses. |
| [Queue tests](../apps/api/test/queues.test.ts) | All 18 passed locally. The PostgreSQL 18 run exercised 17 cases with PGMQ and a connection pool. DEL-05 always closes and reopens an on-disk PGlite database after the fake accepts a public reply. |
| Separate restart check | Reopened a saved `sending` DM with mocked Instagram history. The startup worker made three GET requests, recovered the message ID and completed the execution with one send attempt. |

The [Instagram fake](../packages/testing/src/fake-instagram.ts) stores accepted sends separately from the worker database. It builds comment and DM history from those records. The tests compare recovered IDs and delivery counts, simulate unavailable and delayed history, and verify that two identical DMs leave the action unresolved. Tests move timestamps and queue visibility forward or back to exercise timeouts without sleeping.

Run the automated checks from the repository root with dependencies installed.

```sh
(cd packages/instagram && node --run test -- test/history.test.ts)
(cd packages/database && node --run test -- test/console.test.ts -t 'recovers a comment|rechecks missing|history results')
(cd apps/api && node --run test -- test/queues.test.ts)
```

To exercise competing PostgreSQL sessions, set `TEST_POSTGRES_URL` to an empty disposable database. The migration installs the bundled PGMQ functions. The tests leave profiles and queue records in that database. With the variable unset, the queue suite uses PGlite.

```sh
(cd apps/api && DATABASE_URL="${TEST_POSTGRES_URL:?Set a disposable database URL}" node --run admin -- migrate &&
  TEST_POSTGRES_URL="$TEST_POSTGRES_URL" node --run test -- test/queues.test.ts)
```

**Live Instagram validation remains open.** On a controlled test account, repeat DEL-11 and DEL-08 with a public reply, private prompt and follow-up DM. Interrupt processing after Instagram accepts each send and before the receipt is saved. Compare each recovered `result_id` with the original Instagram ID, verify one visible copy and one send attempt, and confirm that recovery issued only GET requests. Record the outcome for each send type before marking live validation complete.
