import { createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Settings } from '@bloatato/contracts/settings'
import { commit } from '@bloatato/database'
import {
  ageHistoryCheck,
  conversations,
  deadLetters,
  expireConversations,
  interactions,
  makeVisible,
  outboxDelays,
  setAttempt,
  actions as tenantActions,
} from '@bloatato/database/fixtures'
import { createGraphDatabase } from '@bloatato/database/graph-fixture'
import { openConsole } from '@bloatato/database/local'
import { enqueueEvents, pendingJobs, publish, read } from '@bloatato/database/queue'
import {
  atomic,
  claimAction,
  deliveryCandidates,
  finishAction,
  linkInstagramAccount,
  receiveEvent,
  recordDeliveryHistory,
} from '@bloatato/database/runtime'
import { type InstagramEvent, instagramGraph } from '@bloatato/instagram'
import { createFakeGraph } from '@bloatato/instagram/testing'
import { processInbox, processOutbox, reconcileDeliveries, runJobs } from '@bloatato/worker/jobs'
import { afterAll, expect, test, vi } from 'vitest'
import { api, type WithDatabase } from '../src/http.ts'

const db = await openConsole()
const withDatabase: WithDatabase = (run) => run(db)
const instagram = await createGraphDatabase()
afterAll(() => db.destroy())
afterAll(() => instagram.destroy())
const question = "What's your email?"
const guide = 'https://example.org/pricing'
const reply = 'Sent you a DM!'
const config = {
  name: 'Guide',
  cover: 0,
  steps: [
    { kind: 'trigger', type: 'comment.received', keyword: 'pricing' },
    { kind: 'action', type: 'comment.send', text: reply },
    { kind: 'action', type: 'dm.send', text: question },
    { kind: 'trigger', type: 'dm.received', containsEmail: true },
    { kind: 'action', type: 'dm.send', text: guide },
  ],
}

const url = 'https://example.org/api/instagram'
const secrets = { INSTAGRAM_APP_SECRET: 'test-secret', INSTAGRAM_VERIFY_TOKEN: 'challenge-token' }

const matched = {
  historyStatus: 'matched',
  actionStatus: 'accepted',
  conversationStatus: 'completed',
  deliveryCount: 3,
}

type Shop = Awaited<ReturnType<typeof createShop>>

test.concurrent('verify Meta challenges, reject invalid notifications and acknowledge unlinked accounts without scheduling', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.checkWebhookAccess()

  expect(env.getChallenge()).toBe('12345')
  expect(env.getMissingToken()).toBe(403)
  expect(env.getForgedSignature()).toBe(403)
  expect(env.getMalformedPayload()).toBe(400)
  expect(env.getInvalidRequestsDbCalls()).toBe(0)
  expect(env.getUnlinkedStatus()).toBe(200)
  expect(env.getDisabledChallenges()).toEqual(Array(3).fill(404))
  expect(env.getDisabledNotifications()).toEqual(Array(3).fill(404))
  expect(env.getDisabledDbCalls()).toEqual(Array(3).fill(0))
  expect(env.getWakeCount()).toBe(0)
  expect(env.getHasInboxJob()).toBe(false)
  expect(env.getHealthyStatus()).toBe(200)
  expect(env.getOfflineStatus()).toBe(503)
})

test.concurrent('E2E-01 to E2E-04 signed events deliver one ordered guide across redeliveries and a corrected email', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.deliverGuide()

  expect(env.getNotificationStatuses()).toEqual(Array(6).fill(200))
  expect(env.getConsumedNotifications()).toEqual(Array(6).fill(true))
  expect(env.getUnmatchedDelivery()).toBe(false)
  expect(env.getConcurrentDeliveries()).toHaveLength(1)
  expect(env.getPromptDelivery()).toBe(true)
  expect(env.getInitialMessages()).toEqual([
    { message: reply },
    { recipient: { comment_id: 'good' }, message: { text: question } },
  ])
  expect(env.getPromptStatus()).toBe('waiting')
  expect(env.getAfterInvalidEmail()).toEqual(env.getWaiting())
  expect(env.getGuideDelivery()).toBe(true)
  expect(env.getDuplicateDelivery()).toBe(false)
  expect(env.getMessages()).toHaveLength(3)
  expect(env.getGuideMessage()).toEqual({ recipient: { id: 'mia' }, message: { text: guide } })
  expect(await env.getFinalStatus()).toBe('completed')
  expect(env.getNotifications()).toBe(6)
  expect(await env.getPendingJobs()).toBe(0)
})

test.concurrent('LIM-02 a competing comment stays denied when its original conversation ends before dequeue', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.dequeueCompetingComment()

  expect(env.getOriginalStatus()).toBe('failed')
  expect(env.getConsumedComment()).toBe(true)
  expect(env.getQueuedReply()).toBeUndefined()
  expect(await env.getInteractions()).toContainEqual({
    event_id: 'competing',
    denied_reason: 'conversation_active',
  })
})

test.concurrent('DEL-06 only the scheduled attempt can retry a confirmed rejection', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.retryThrottledGuide()

  expect(env.getStaleJob()).toBe(true)
  expect(env.getEarlySends()).toBe(0)
  expect(env.getScheduledJob()).toBe(true)
  expect(env.getScheduledSends()).toBe(1)
  expect(await env.getFinalStatus()).toBe('completed')
})

test.concurrent('DEL-16 transient failures schedule three delayed retries before a single dead letter', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.exhaustRetries()

  expect(env.getProcessedAttempts()).toEqual(Array(4).fill(true))
  expect(env.getEarlyRetries()).toEqual(Array(4).fill(false))
  expect(env.getDelayedCounts()).toEqual(Array(3).fill(1))
  expect(env.getRetryDelay({ attempt: 1 })).toBeGreaterThanOrEqual(1.5)
  expect(env.getRetryDelay({ attempt: 1 })).toBeLessThan(4.5)
  expect(env.getRetryDelay({ attempt: 2 })).toBeGreaterThanOrEqual(3.5)
  expect(env.getRetryDelay({ attempt: 2 })).toBeLessThan(8.5)
  expect(env.getRetryDelay({ attempt: 3 })).toBeGreaterThanOrEqual(7.5)
  expect(env.getRetryDelay({ attempt: 3 })).toBeLessThan(16.5)
  expect(env.getRejectionCount()).toBe(4)
  expect(await env.getFinalStatus()).toBe('failed')
  expect(await env.getDeadLetters()).toMatchObject([
    { step_index: 1, attempts: 4, reason: 'transient_retries_exhausted' },
  ])
})

test.concurrent('DEL-07 a permanently rejected question closes the run without repeating the public reply', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.rejectQuestion()

  expect(env.getRejectedPrompts()).toBe(1)
  expect(env.getFailedConversation()).toMatchObject({ status: 'failed', expires_at: null })
  expect(env.getFailedActions()).toMatchObject([
    { status: 'accepted', step_index: 1, attempts: 1 },
    { status: 'failed', step_index: 2, attempts: 1, result_id: null },
  ])
  expect(env.getRedelivery()).toEqual([])
  expect(env.getNextDelivery()).toBe(false)
  expect(await env.getDeliveries()).toMatchObject([{ body: { message: reply } }])
})

test.concurrent('DEL-08 losing a receipt or an outbox lease cannot authorize a second send', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.loseReceipt()

  expect(env.getLostRequests()).toBe(1)
  expect(env.getLeaseRedelivery()).toBe(false)
  expect(env.getUncertainActions()).toMatchObject([{ status: 'unknown', attempts: 1 }])
  expect(await env.getDeadLetters()).toEqual([])
})

test.concurrent('DEL-01 competing workers consume duplicate notifications and duplicate jobs with one public reply', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.raceWorkers()

  expect(env.getInboxClaims()).toEqual([true, true])
  expect(env.getClaimedConversations()).toHaveLength(1)
  expect(env.getOutboxClaims()).toEqual([true, true])
  expect(env.getSendCount()).toBe(1)
  expect(await env.getDeliveries()).toMatchObject([{ body: { message: reply } }])
  expect(await env.getActions()).toMatchObject([
    { status: 'accepted', step_index: 1, attempts: 1 },
    { status: 'pending', step_index: 2, attempts: 0 },
  ])
})

test.concurrent('DEL-11 and DEL-12 a lost prompt receipt survives unavailable and delayed history without resending', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.recoverLostPrompt()

  expect(env.getInitialDeliveries()).toMatchObject([
    { body: { message: reply } },
    { body: { message: { text: question } } },
  ])
  expect(env.getDeadline()).toBeInstanceOf(Date)
  expect(env.getHistoryResults()).toMatchObject([[{ status: 'unavailable' }], [{ status: 'not_found' }]])
  expect(env.getUncertainPrompts()).toMatchObject([
    { status: 'unknown', result_id: null, attempts: 1, history_status: 'unavailable' },
    { status: 'unknown', result_id: null, attempts: 1, history_status: 'not_found' },
  ])
  expect(env.getPendingConversations()).toMatchObject(
    Array(2).fill({ status: 'running', step_index: 2, expires_at: env.getDeadline() }),
  )
  expect(env.getPrematureSends()).toEqual(Array(2).fill(false))
  expect(env.getImmediateRechecks()).toEqual(Array(2).fill([]))
  expect(env.getMatchedHistory()).toMatchObject([{ status: 'matched', step_index: 2 }])
  expect(env.getHistoryMethods()).toEqual(new Set(['GET']))
  expect(env.getAcceptedPrompt()).toMatchObject({ status: 'accepted', result_id: env.getPromptId(), attempts: 1 })
  expect(env.getResumedConversation()).toMatchObject({
    status: 'waiting',
    step_index: 3,
    expires_at: env.getDeadline(),
  })
  expect(env.getFirstDelivery()).toBe(true)
  expect(env.getRepeatedSend()).toBe(false)
  expect(await env.getDeliveries()).toMatchObject([
    ...env.getInitialDeliveries(),
    { body: { recipient: { id: 'mia' }, message: { text: guide } } },
  ])
  expect(await env.getFinalStatus()).toBe('completed')
})
for (const { name, attempts, ambiguous, historyStatus, actionStatus, conversationStatus, deliveryCount, retriedAt } of [
  { name: 'DEL-08 recover a guide accepted before a 503', attempts: 1, ambiguous: false, ...matched, retriedAt: null },
  {
    name: 'DEL-06 recover a guide accepted on retry after throttling',
    attempts: 2,
    ambiguous: false,
    ...matched,
    retriedAt: expect.any(Date),
  },
  {
    name: 'DEL-12 leave two identical guide DMs unresolved',
    attempts: 1,
    ambiguous: true,
    historyStatus: 'ambiguous',
    actionStatus: 'unknown',
    conversationStatus: 'running',
    deliveryCount: 4,
    retriedAt: null,
  },
]) {
  function receipt(id: unknown) {
    if (ambiguous) return null
    return String(id)
  }
  test.concurrent(name, async () => {
    const env = new TestEnv()
    await env.setupShop()

    await env.recoverGuide({ attempts, ambiguous })

    expect(env.getEarlyRetry()).toEqual(Array(attempts - 1).fill(false))
    expect(env.getPending()).toMatchObject({ status: 'unknown', attempts })
    expect(env.getGuideDeliveries()).toHaveLength(3)
    expect(env.getGuidePayload()).toEqual({ recipient: { id: 'mia' }, message: { text: guide } })
    expect(env.getDuplicateGuideSend()).toBe(false)
    expect(env.getRecovery()).toMatchObject([{ status: historyStatus, step_index: 4 }])
    expect(env.getRecoveredAction()).toMatchObject({
      status: actionStatus,
      history_status: historyStatus,
      result_id: receipt(env.getGuideDeliveries()[2].id),
      attempts,
    })
    expect(env.getRecoveredStatus()).toBe(conversationStatus)
    expect(await env.getDeliveries()).toHaveLength(deliveryCount)
    expect(env.getPending()).toMatchObject({ retried_at: retriedAt })
  })
}

test.concurrent('DEL-15 disabling during a send prevents the late receipt from scheduling a prompt', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.disableDuringSend()

  expect(env.getCancelledConversation()).toMatchObject({ status: 'cancelled', step_index: 1 })
  expect(env.getSendAfterDisable()).toBe(false)
  expect(await env.getDeliveries()).toMatchObject([{ body: { message: reply } }])
  expect(await env.getActions()).toMatchObject([{ step_index: 1, attempts: 1, result_id: null }])
})

test.concurrent('an aborted transition leaves the original inbox message available and rolls back the outbox', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.interruptTransition()

  expect(env.getInterruption()).toMatchObject({ message: expect.stringContaining('interrupted') })
  expect(env.getStagedJob()).toEqual([expect.anything()])
  expect(env.getCommittedJob()).toBeUndefined()
  expect(env.getRetriedJob()).toBe(true)
  expect(await env.getFinalStatus()).toBe('running')
})

for (const { name, cancel, status, step_index, sends } of [
  {
    name: 'DEL-14 a DM arriving before the prompt receipt can advance only its original prompt',
    cancel: false,
    status: 'running',
    step_index: 4,
    sends: 1,
  },
  {
    name: 'DEL-15 a DM arriving before the prompt receipt cannot escape a cancelled run',
    cancel: true,
    status: 'cancelled',
    step_index: 2,
    sends: 0,
  },
]) {
  test.concurrent(name, async () => {
    const env = new TestEnv()
    await env.setupShop()

    await env.deliverEarlyReply({ cancel })

    expect(env.getInitialRead()).toBe(true)
    expect(env.getPendingStep()).toBe(2)
    expect(env.getRetryRead()).toBe(true)
    expect(env.getConversation()).toMatchObject({ status, step_index })
    expect(env.getEarlyInteractions()).toHaveLength(2)
    expect(env.getPromptJob()).toBe(true)
    expect(env.getGuideJob()).toBe(!cancel)
    expect(env.getSends()).toBe(sends)
  })
}

test.concurrent('DEL-05 restart after a committed webhook and an unconfirmed send without replaying either', {
  timeout: 15000,
}, async () => {
  const env = new TestEnv()

  await env.restartWorker()

  expect(env.getWebhookStatus()).toBe(200)
  expect(env.getRestartError()).toMatchObject({
    message: expect.stringContaining('driver has already been destroyed'),
  })
  expect(env.getPublished()).toMatchObject({ path: '/v27.0/c/replies', body: { message: reply } })
  expect(env.getStranded()).toEqual([{ status: 'sending', attempts: 1, result_id: null }])
  expect(env.getCallsBeforeRecovery()).toEqual([])
  expect(env.getRecoveryCalls()).toEqual(['GET /v27.0/c/replies', `POST /v27.0/${env.getAccountId()}/messages`])
  expect(env.getRestartedDeliveries()).toMatchObject([
    env.getPublished(),
    { body: { recipient: { comment_id: 'c' }, message: { text: question } } },
  ])
  expect(env.getRestartedActions()).toMatchObject([
    { status: 'accepted', result_id: String(env.getPublished().id), attempts: 1, history_status: 'matched' },
    { status: 'accepted', result_id: String(env.getRestartedDeliveries()[1].id), attempts: 1 },
  ])
  expect(env.getRestartedConversations()).toMatchObject([{ status: 'waiting', step_index: 3 }])
})

test.concurrent('E2E-05 and E2E-06 an expired reply stays closed when an independent DM rule also matches', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.expirePendingReply()

  expect(env.getConsumedReply()).toBe(true)
  expect(await env.getFinalStatus()).toBe('expired')
  expect(env.getExpiredOutboxJob()).toBeUndefined()
})

test.concurrent('ROB-01 two distinct simultaneous replies authorize one guide', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.raceReplies()

  expect(env.getReads()).toEqual([true, true])
  expect(env.getFirstGuide()).toBe(true)
  expect(env.getDuplicateGuide()).toBe(false)
  expect(await env.getInteractions()).toHaveLength(3)
  expect(await env.getConversations()).toMatchObject([{ id: env.getRaceRepliesWaiting().id, status: 'completed' }])
  expect(env.getGuides()).toMatchObject([{ body: { message: { text: guide } } }])
})

test.concurrent('ROB-02 an unthreaded DM queued before expiry cannot start a competing automation', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.expireQueuedReply()

  expect(env.getProcessed()).toBe(true)
  expect(await env.getConversations()).toMatchObject([{ id: env.getOriginalWait().id, status: 'expired' }])
  expect(await env.getInteractions()).toContainEqual({
    event_id: 'queued',
    denied_reason: 'conversation_active',
  })
  expect(await env.getPendingJobs()).toBe(0)
})

test.concurrent('ROB-03 a queued reply cannot transfer to a replacement conversation for the same contact', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.replaceConversation()

  expect(env.getNextId()).not.toBe(env.getFirst().id)
  expect(await env.getConversations()).toContainEqual(
    expect.objectContaining({ id: env.getNext().id, status: 'waiting' }),
  )
  expect(await env.getInteractions()).toContainEqual({
    event_id: 'old',
    denied_reason: 'conversation_active',
  })
  expect(await env.getPendingJobs()).toBe(0)
})

test.concurrent('ROB-06 competing recovery transactions cannot assign a receipt to two contacts', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.raceReceipts()

  expect(env.getCandidates()).toHaveLength(2)
  expect(env.getOutcomes()).toEqual(['ambiguous', 'matched'])
  expect(env.getAcceptedReceipts()).toHaveLength(1)
  expect(env.getPrompts()).toHaveLength(1)
})

test('ROB-09 competing workers cannot exceed the last available conversation slot', async () => {
  const env = new TestEnv()

  await env.setupShop({ maxConversationsPerPerson: 1 })

  await env.raceLastSlot()

  expect(env.getInitialConversations()).toHaveLength(1)
  expect(env.getInitialActions()).toHaveLength(1)
  expect(env.getLastSlotStatus()).toBe('completed')
  expect(await env.getInteractions()).toContainEqual({
    event_id: 'over-limit',
    denied_reason: 'conversation_limit',
  })
  expect(await env.getPendingJobs()).toBe(0)
})

test.concurrent('ROB-10 disabling while a retry is delayed cancels delivery and drains the stale job', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.disableBeforeRetry()

  expect(env.getRetryDelays()).toHaveLength(1)
  expect(env.getDrained()).toBe(true)
  expect(await env.getActions()).toMatchObject([{ status: 'cancelled', attempts: 1 }])
  expect(await env.getDeliveries()).toHaveLength(0)
  expect(await env.getPendingJobs()).toBe(0)
})

test.concurrent('ROB-13 a competing post never redirects the original public or private reply', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.competeAcrossPosts()

  expect(await env.getDeliveries()).toMatchObject([
    { path: '/v27.0/comment/replies' },
    { body: { recipient: { comment_id: 'comment' } } },
  ])
  expect(await env.getInteractions()).toContainEqual({
    event_id: 'second',
    denied_reason: 'conversation_active',
  })
})

test.concurrent('ROB-15 an email during prompt backoff cannot answer an undelivered question', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.answerDuringBackoff()

  expect(env.getBackoffInteractions()).toContainEqual({
    event_id: 'email',
    denied_reason: 'conversation_active',
  })
  expect(await env.getFinalStatus()).toBe('waiting')
  expect(await env.getPendingJobs()).toBe(0)
  expect(await env.getDeliveries()).toHaveLength(2)
})

test.concurrent('ROB-16 a delayed reply between prompt attempts predates the successful retry', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.delayDuringRetry()

  expect(env.getPendingStatus()).toBe('waiting')
  expect(env.getPrematureSend()).toBe(false)
  expect(await env.getFinalStatus()).toBe('completed')
})

test.concurrent('ROB-20 identical comment and DM identifiers on two accounts remain independent', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.replyAcrossAccounts()

  expect(env.getOtherStatus()).toBe('waiting')
  expect(env.getStatuses()).toEqual(Array(2).fill('completed'))
  expect(env.getInteractionCounts()).toEqual(Array(2).fill(2))
  expect(env.getGuidePaths()).toMatchObject([
    [{ path: `/v27.0/${env.getShop().accountId}/messages` }],
    [{ path: `/v27.0/${env.getOther().accountId}/messages` }],
  ])
})

test.concurrent('ROB-33 a signed batch retains valid events around malformed and unsupported changes', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.sendMixedBatch()

  expect(env.getBatchStatus()).toBe(200)
  expect(env.getBatchWakeCount()).toBe(1)
  expect(env.getExtraRead()).toBe(false)
  expect(env.getEventIds()).toEqual(['leo', 'mia'])
  expect(await env.getActions()).toHaveLength(2)
})

test.concurrent('ROB-38 a direct delivery receipt already used by a different DM cannot complete the guide', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.reuseReceipt()

  expect(env.getPromptReceipt()).toBeTruthy()
  expect(env.getReceiptOwners()).toHaveLength(1)
  expect(env.getReusedReceiptStatus()).not.toBe('completed')
  expect(env.getExtraSend()).toBe(false)
})

test.concurrent('ROB-40 a successful DM receipt for the wrong recipient cannot complete the conversation', async () => {
  const env = new TestEnv()
  await env.setupShop()

  await env.misdirectReceipt()

  expect(env.getGuideAction()).toMatchObject({ status: 'unknown', result_id: null, attempts: 1 })
  expect(env.getWrongRecipientStatus()).not.toBe('completed')
  expect(env.getWrongRecipientRetry()).toBe(false)
})

test.each([
  { name: 'private prompt', step: 2, status: 'waiting', sends: 2 },
  { name: 'final guide', step: 4, status: 'completed', sends: 3 },
])(
  'ROB-08 recover the $name after restarting between Graph acceptance and receipt commit',
  { timeout: 30000 },
  async ({ step, status, sends }) => {
    const env = new TestEnv()

    await env.restartAfterAcceptance({ step })

    expect(env.getLostReceiptError()).toMatchObject({
      message: expect.stringContaining('driver has already been destroyed'),
    })
    expect(env.getBeforeRestart()).toHaveLength(sends)
    expect(env.getUnconfirmedAction()).toEqual([{ status: 'sending', attempts: 1, result_id: null }])
    expect(env.getRequestCount()).toBeGreaterThan(0)
    expect(env.getMethods()).toEqual(Array(env.getRequestCount()).fill('GET'))
    expect(env.getRestoredDeliveries()).toEqual(env.getBeforeRestart())
    expect(env.getRestoredAction()).toMatchObject({
      status: 'accepted',
      history_status: 'matched',
      attempts: 1,
      result_id: String(env.getBeforeRestart().at(-1)!.id),
    })
    expect(env.getRestoredConversations()).toMatchObject([{ status, step_index: step + 1 }])
    expect(env.getRestoredJobs()).toBe(0)
  },
)

class TestEnv {
  private shop!: Shop
  getPendingJobs() {
    return pendingJobs(db, this.shop.tenant_id)
  }
  getActions() {
    return this.shop.actions()
  }
  getInteractions() {
    return interactions(db, this.shop.tenant_id)
  }
  getDeliveries() {
    return this.shop.graph.deliveries()
  }
  getConversations() {
    return conversations(db, this.shop.tenant_id)
  }
  async getFinalStatus() {
    return (await this.shop.run()).status
  }
  getDeadLetters() {
    return deadLetters(db, this.shop.tenant_id)
  }
  async setupShop({ maxConversationsPerPerson = null }: { maxConversationsPerPerson?: number | null } = {}) {
    this.shop = await createShop(db, maxConversationsPerPerson)
  }
  private checkWebhookAccessResult!: Awaited<ReturnType<typeof checkWebhookAccess>>
  async checkWebhookAccess() {
    this.checkWebhookAccessResult = await checkWebhookAccess(this.shop)
  }
  getChallenge = () => this.checkWebhookAccessResult.challenge
  getMissingToken = () => this.checkWebhookAccessResult.missingToken
  getForgedSignature = () => this.checkWebhookAccessResult.forgedSignature
  getMalformedPayload = () => this.checkWebhookAccessResult.malformedPayload
  getInvalidRequestsDbCalls = () => this.checkWebhookAccessResult.invalidRequestsDbCalls
  getUnlinkedStatus = () => this.checkWebhookAccessResult.unlinkedStatus
  getDisabledChallenges = () => this.checkWebhookAccessResult.disabledChallenges
  getDisabledNotifications = () => this.checkWebhookAccessResult.disabledNotifications
  getDisabledDbCalls = () => this.checkWebhookAccessResult.disabledDbCalls
  getWakeCount = () => this.checkWebhookAccessResult.wakeCount
  getHasInboxJob = () => this.checkWebhookAccessResult.hasInboxJob
  getHealthyStatus = () => this.checkWebhookAccessResult.healthyStatus
  getOfflineStatus = () => this.checkWebhookAccessResult.offlineStatus

  private deliverGuideResult!: Awaited<ReturnType<typeof deliverGuide>>
  async deliverGuide() {
    this.deliverGuideResult = await deliverGuide(this.shop)
  }
  getWaiting = () => this.deliverGuideResult.waiting
  getNotificationStatuses = () => this.deliverGuideResult.notificationStatuses
  getConsumedNotifications = () => this.deliverGuideResult.consumedNotifications
  getUnmatchedDelivery = () => this.deliverGuideResult.unmatchedDelivery
  getConcurrentDeliveries = () => this.deliverGuideResult.concurrentDeliveries
  getPromptDelivery = () => this.deliverGuideResult.promptDelivery
  getInitialMessages = () => this.deliverGuideResult.initialMessages
  getPromptStatus = () => this.deliverGuideResult.promptStatus
  getAfterInvalidEmail = () => this.deliverGuideResult.afterInvalidEmail
  getGuideDelivery = () => this.deliverGuideResult.guideDelivery
  getDuplicateDelivery = () => this.deliverGuideResult.duplicateDelivery
  getMessages = () => this.deliverGuideResult.messages
  getGuideMessage = () => this.deliverGuideResult.guideMessage

  getNotifications = () => this.deliverGuideResult.wakeCount

  private dequeueCompetingCommentResult!: Awaited<ReturnType<typeof dequeueCompetingComment>>
  async dequeueCompetingComment() {
    this.dequeueCompetingCommentResult = await dequeueCompetingComment(this.shop)
  }
  getOriginalStatus = () => this.dequeueCompetingCommentResult.originalStatus
  getConsumedComment = () => this.dequeueCompetingCommentResult.consumedComment
  getQueuedReply = () => this.dequeueCompetingCommentResult.queuedReply

  private retryThrottledGuideResult!: Awaited<ReturnType<typeof retryThrottledGuide>>
  async retryThrottledGuide() {
    this.retryThrottledGuideResult = await retryThrottledGuide(this.shop)
  }
  getStaleJob = () => this.retryThrottledGuideResult.staleJob
  getEarlySends = () => this.retryThrottledGuideResult.earlySends
  getScheduledJob = () => this.retryThrottledGuideResult.scheduledJob
  getScheduledSends = () => this.retryThrottledGuideResult.scheduledSends

  private exhaustRetriesResult!: Awaited<ReturnType<typeof exhaustRetries>>
  async exhaustRetries() {
    this.exhaustRetriesResult = await exhaustRetries(this.shop)
  }
  getProcessedAttempts = () => this.exhaustRetriesResult.processedAttempts
  getEarlyRetries = () => this.exhaustRetriesResult.earlyRetries
  getDelayedCounts = () => this.exhaustRetriesResult.delayedCounts
  getRetryDelay({ attempt }: { attempt: number }) {
    return this.exhaustRetriesResult.delays[attempt - 1]
  }
  getRejectionCount = () => this.exhaustRetriesResult.rejectionCount

  private rejectQuestionResult!: Awaited<ReturnType<typeof rejectQuestion>>
  async rejectQuestion() {
    this.rejectQuestionResult = await rejectQuestion(this.shop)
  }
  getRejectedPrompts = () => this.rejectQuestionResult.rejectionCount
  getFailedConversation = () => this.rejectQuestionResult.failedConversation
  getFailedActions = () => this.rejectQuestionResult.failedActions
  getRedelivery = () => this.rejectQuestionResult.redelivery
  getNextDelivery = () => this.rejectQuestionResult.nextDelivery

  private loseReceiptResult!: Awaited<ReturnType<typeof loseReceipt>>
  async loseReceipt() {
    this.loseReceiptResult = await loseReceipt(this.shop)
  }
  getLostRequests = () => this.loseReceiptResult.lostRequests
  getLeaseRedelivery = () => this.loseReceiptResult.redelivery
  getUncertainActions = () => this.loseReceiptResult.uncertainActions

  private raceWorkersResult!: Awaited<ReturnType<typeof raceWorkers>>
  async raceWorkers() {
    this.raceWorkersResult = await raceWorkers(this.shop)
  }
  getInboxClaims = () => this.raceWorkersResult.inboxClaims
  getClaimedConversations = () => this.raceWorkersResult.conversations
  getOutboxClaims = () => this.raceWorkersResult.outboxClaims
  getSendCount = () => this.raceWorkersResult.sendCount

  private recoverLostPromptResult!: Awaited<ReturnType<typeof recoverLostPrompt>>
  async recoverLostPrompt() {
    this.recoverLostPromptResult = await recoverLostPrompt(this.shop)
  }
  getPromptId = () => this.recoverLostPromptResult.promptId
  getInitialDeliveries = () => this.recoverLostPromptResult.initialDeliveries
  getDeadline = () => this.recoverLostPromptResult.deadline
  getHistoryResults = () => this.recoverLostPromptResult.historyResults
  getUncertainPrompts = () => this.recoverLostPromptResult.uncertainPrompts
  getPendingConversations = () => this.recoverLostPromptResult.pendingConversations
  getPrematureSends = () => this.recoverLostPromptResult.prematureSends
  getImmediateRechecks = () => this.recoverLostPromptResult.immediateRechecks
  getMatchedHistory = () => this.recoverLostPromptResult.matchedHistory
  getHistoryMethods = () => this.recoverLostPromptResult.historyMethods
  getAcceptedPrompt = () => this.recoverLostPromptResult.acceptedPrompt
  getResumedConversation = () => this.recoverLostPromptResult.resumedConversation
  getFirstDelivery = () => this.recoverLostPromptResult.firstDelivery
  getRepeatedSend = () => this.recoverLostPromptResult.duplicateDelivery

  private recoverGuideResult!: Awaited<ReturnType<typeof recoverGuide>>
  async recoverGuide(options: { attempts: number; ambiguous: boolean }) {
    this.recoverGuideResult = await recoverGuide(this.shop, options)
  }
  getEarlyRetry = () => this.recoverGuideResult.earlyRetry
  getPending = () => this.recoverGuideResult.pending
  getGuideDeliveries = () => this.recoverGuideResult.initialDeliveries
  getGuidePayload = () => this.recoverGuideResult.guidePayload
  getDuplicateGuideSend = () => this.recoverGuideResult.duplicateDelivery
  getRecovery = () => this.recoverGuideResult.recovery
  getRecoveredStatus = () => this.recoverGuideResult.recoveredStatus
  getRecoveredAction = () => this.recoverGuideResult.recoveredAction

  private disableDuringSendResult!: Awaited<ReturnType<typeof disableDuringSend>>
  async disableDuringSend() {
    this.disableDuringSendResult = await disableDuringSend(this.shop)
  }
  getCancelledConversation = () => this.disableDuringSendResult.cancelledConversation
  getSendAfterDisable = () => this.disableDuringSendResult.nextDelivery

  private interruptTransitionResult!: Awaited<ReturnType<typeof interruptTransition>>
  async interruptTransition() {
    this.interruptTransitionResult = await interruptTransition(this.shop)
  }
  getInterruption = () => this.interruptTransitionResult.interruption
  getStagedJob = () => this.interruptTransitionResult.stagedJob
  getCommittedJob = () => this.interruptTransitionResult.committedJob
  getRetriedJob = () => this.interruptTransitionResult.retriedJob

  private deliverEarlyReplyResult!: Awaited<ReturnType<typeof deliverEarlyReply>>
  async deliverEarlyReply(options: { cancel: boolean }) {
    this.deliverEarlyReplyResult = await deliverEarlyReply(this.shop, options)
  }
  getInitialRead = () => this.deliverEarlyReplyResult.initialRead
  getPendingStep = () => this.deliverEarlyReplyResult.pendingStep
  getRetryRead = () => this.deliverEarlyReplyResult.retryRead
  getConversation = () => this.deliverEarlyReplyResult.conversation
  getEarlyInteractions = () => this.deliverEarlyReplyResult.interactions
  getPromptJob = () => this.deliverEarlyReplyResult.promptJob
  getGuideJob = () => this.deliverEarlyReplyResult.guideJob
  getSends = () => this.deliverEarlyReplyResult.sends

  private restartWorkerResult!: Awaited<ReturnType<typeof restartWorker>>
  async restartWorker() {
    this.restartWorkerResult = await restartWorker()
  }
  getAccountId = () => this.restartWorkerResult.accountId
  getWebhookStatus = () => this.restartWorkerResult.webhookStatus
  getRestartError = () => this.restartWorkerResult.interruption
  getPublished = () => this.restartWorkerResult.published
  getStranded = () => this.restartWorkerResult.stranded
  getCallsBeforeRecovery = () => this.restartWorkerResult.callsBeforeRecovery
  getRecoveryCalls = () => this.restartWorkerResult.recoveryCalls
  getRestartedDeliveries = () => this.restartWorkerResult.deliveries
  getRestartedActions = () => this.restartWorkerResult.actions
  getRestartedConversations = () => this.restartWorkerResult.conversations

  private expirePendingReplyResult!: Awaited<ReturnType<typeof expirePendingReply>>
  async expirePendingReply() {
    this.expirePendingReplyResult = await expirePendingReply(this.shop)
  }
  getConsumedReply = () => this.expirePendingReplyResult.consumedReply

  getExpiredOutboxJob = () => this.expirePendingReplyResult.queuedReply

  private raceRepliesResult!: Awaited<ReturnType<typeof raceReplies>>
  async raceReplies() {
    this.raceRepliesResult = await raceReplies(this.shop)
  }
  getRaceRepliesWaiting = () => this.raceRepliesResult.waiting
  getReads = () => this.raceRepliesResult.reads
  getFirstGuide = () => this.raceRepliesResult.firstGuide
  getDuplicateGuide = () => this.raceRepliesResult.duplicateGuide

  getGuides = () => this.raceRepliesResult.guides

  private expireQueuedReplyResult!: Awaited<ReturnType<typeof expireQueuedReply>>
  async expireQueuedReply() {
    this.expireQueuedReplyResult = await expireQueuedReply(this.shop)
  }
  getOriginalWait = () => this.expireQueuedReplyResult.waiting
  getProcessed = () => this.expireQueuedReplyResult.processed

  private replaceConversationResult!: Awaited<ReturnType<typeof replaceConversation>>
  async replaceConversation() {
    this.replaceConversationResult = await replaceConversation(this.shop)
  }
  getFirst = () => this.replaceConversationResult.first
  getNext = () => this.replaceConversationResult.next
  getNextId = () => this.replaceConversationResult.nextId

  private raceReceiptsResult!: Awaited<ReturnType<typeof raceReceipts>>
  async raceReceipts() {
    this.raceReceiptsResult = await raceReceipts(this.shop)
  }
  getCandidates = () => this.raceReceiptsResult.candidates
  getOutcomes = () => this.raceReceiptsResult.outcomes
  getAcceptedReceipts = () => this.raceReceiptsResult.acceptedReceipts
  getPrompts = () => this.raceReceiptsResult.prompts

  private raceLastSlotResult!: Awaited<ReturnType<typeof raceLastSlot>>
  async raceLastSlot() {
    this.raceLastSlotResult = await raceLastSlot(this.shop)
  }
  getInitialConversations = () => this.raceLastSlotResult.conversations
  getInitialActions = () => this.raceLastSlotResult.actions
  getLastSlotStatus = () => this.raceLastSlotResult.finalStatus

  private disableBeforeRetryResult!: Awaited<ReturnType<typeof disableBeforeRetry>>
  async disableBeforeRetry() {
    this.disableBeforeRetryResult = await disableBeforeRetry(this.shop)
  }
  getRetryDelays = () => this.disableBeforeRetryResult.delays
  getDrained = () => this.disableBeforeRetryResult.drained

  async competeAcrossPosts() {
    await competeAcrossPosts(this.shop)
  }

  private answerDuringBackoffResult!: Awaited<ReturnType<typeof answerDuringBackoff>>
  async answerDuringBackoff() {
    this.answerDuringBackoffResult = await answerDuringBackoff(this.shop)
  }
  getBackoffInteractions = () => this.answerDuringBackoffResult.interactions

  private delayDuringRetryResult!: Awaited<ReturnType<typeof delayDuringRetry>>
  async delayDuringRetry() {
    this.delayDuringRetryResult = await delayDuringRetry(this.shop)
  }
  getPendingStatus = () => this.delayDuringRetryResult.pendingStatus
  getPrematureSend = () => this.delayDuringRetryResult.prematureSend

  private replyAcrossAccountsResult!: Awaited<ReturnType<typeof replyAcrossAccounts>>
  async replyAcrossAccounts() {
    this.replyAcrossAccountsResult = await replyAcrossAccounts(this.shop)
  }
  getShop = () => this.replyAcrossAccountsResult.shop
  getOther = () => this.replyAcrossAccountsResult.other
  getOtherStatus = () => this.replyAcrossAccountsResult.otherStatus
  getStatuses = () => this.replyAcrossAccountsResult.statuses
  getInteractionCounts = () => this.replyAcrossAccountsResult.interactionCounts
  getGuidePaths = () => this.replyAcrossAccountsResult.guidePaths

  private sendMixedBatchResult!: Awaited<ReturnType<typeof sendMixedBatch>>
  async sendMixedBatch() {
    this.sendMixedBatchResult = await sendMixedBatch(this.shop)
  }
  getBatchStatus = () => this.sendMixedBatchResult.webhookStatus
  getBatchWakeCount = () => this.sendMixedBatchResult.wakeCount
  getExtraRead = () => this.sendMixedBatchResult.extraRead
  getEventIds = () => this.sendMixedBatchResult.eventIds

  private reuseReceiptResult!: Awaited<ReturnType<typeof reuseReceipt>>
  async reuseReceipt() {
    this.reuseReceiptResult = await reuseReceipt(this.shop)
  }
  getPromptReceipt = () => this.reuseReceiptResult.promptReceipt
  getReceiptOwners = () => this.reuseReceiptResult.receiptOwners
  getReusedReceiptStatus = () => this.reuseReceiptResult.finalStatus
  getExtraSend = () => this.reuseReceiptResult.extraSend

  private misdirectReceiptResult!: Awaited<ReturnType<typeof misdirectReceipt>>
  async misdirectReceipt() {
    this.misdirectReceiptResult = await misdirectReceipt(this.shop)
  }
  getGuideAction = () => this.misdirectReceiptResult.guideAction
  getWrongRecipientStatus = () => this.misdirectReceiptResult.finalStatus
  getWrongRecipientRetry = () => this.misdirectReceiptResult.extraSend

  private restartAfterAcceptanceResult!: Awaited<ReturnType<typeof restartAfterAcceptance>>
  async restartAfterAcceptance(options: { step: number }) {
    this.restartAfterAcceptanceResult = await restartAfterAcceptance(options)
  }
  getLostReceiptError = () => this.restartAfterAcceptanceResult.interruption
  getBeforeRestart = () => this.restartAfterAcceptanceResult.initialDeliveries
  getUnconfirmedAction = () => this.restartAfterAcceptanceResult.stranded
  getRequestCount = () => this.restartAfterAcceptanceResult.requestCount
  getMethods = () => this.restartAfterAcceptanceResult.methods
  getRestoredDeliveries = () => this.restartAfterAcceptanceResult.deliveries
  getRestoredAction = () => this.restartAfterAcceptanceResult.recoveredAction
  getRestoredConversations = () => this.restartAfterAcceptanceResult.conversations
  getRestoredJobs = () => this.restartAfterAcceptanceResult.pendingJobs
}

async function createShop(
  db: Awaited<ReturnType<typeof openConsole>>,
  maxConversationsPerPerson: number | null = null,
) {
  const { tenant_id } = await commit(db, {
    type: 'tenant',
    name: 'North',
    handle: `shop_${crypto.randomUUID().slice(0, 8)}`,
  })
  const accountId = `ig_${tenant_id}`
  await linkInstagramAccount(db, tenant_id, accountId)
  const { automationId } = await commit(db, {
    type: 'automation',
    tenant_id,
    draft_config: { ...config, maxConversationsPerPerson },
  })
  const key = { tenant_id, id: automationId, revision: 1 }
  await commit(db, { ...key, type: 'approve', runs: [{ input: 'pricing', replies: ['mia@example.org'] }] })
  await commit(db, { ...key, type: 'toggle', enabled: true })
  const comment: InstagramEvent = {
    accountId,
    eventId: 'comment',
    mediaId: 'post',
    occurredAt: Date.now(),
    type: 'comment.received',
    contactId: 'mia',
    text: 'pricing',
  }
  const incoming = () => processInbox(db, tenant_id)
  const answer = async (replyTo?: string) => {
    await publish(db, 'inbox', {
      tenant_id,
      event: {
        type: 'dm.received',
        accountId,
        contactId: 'mia',
        eventId: 'email',
        replyTo,
        occurredAt: Date.now(),
        text: 'mia@example.org',
      },
    })
    if (!(await incoming())) throw new Error('Missing queued reply')
  }
  const sentAt = new Date(Date.now() - 120_000)
  const graph = createFakeGraph(instagram, tenant_id, comment.contactId, { accountId, sentAt })
  const client = (request: typeof fetch) => instagramGraph(accountId, 'test-token', request)
  const outgoing = (request: typeof fetch = graph.request) => processOutbox(db, () => client(request), tenant_id)
  const recover = (request: typeof fetch = graph.request) => reconcileDeliveries(db, client(request))
  const actions = () => tenantActions(db, tenant_id)
  const run = async () => {
    const [conversation] = await conversations(db, tenant_id)
    if (!conversation) throw new Error('Missing conversation')
    return conversation
  }
  return { tenant_id, accountId, comment, key, incoming, outgoing, run, actions, graph, sentAt, recover, answer }
}
function requestApi(request: Request, settings: Settings, withDatabase: WithDatabase, wake: () => void) {
  return api.fetch(request, {
    settings,
    withDatabase,
    withConsole: withDatabase,
    consoleAllowed: false,
    drain: vi.fn(),
    wake,
  })
}

function post(payload: unknown, secret = secrets.INSTAGRAM_APP_SECRET) {
  const body = JSON.stringify(payload)
  const mac = createHmac('sha256', secret).update(body).digest('hex')
  return new Request(url, { method: 'POST', body, headers: { 'X-Hub-Signature-256': `sha256=${mac}` } })
}
function delivery(account: string, id: string, text: string, dm = false) {
  if (dm) {
    const messaging = [
      { sender: { id: 'mia' }, recipient: { id: account }, timestamp: Date.now(), message: { mid: id, text } },
    ]
    return { object: 'instagram', entry: [{ id: account, messaging }] }
  }
  const changes = [{ field: 'comments', value: { id, from: { id: 'mia' }, media: { id: 'post' }, text } }]
  return { object: 'instagram', entry: [{ id: account, changes }] }
}
async function visible(tenant_id: string, queue: 'inbox' | 'outbox', database = db) {
  if ((await makeVisible(database, tenant_id, queue)) !== 1)
    throw new Error(`Expected exactly one delayed job in ${queue}`)
}

async function rejection(operation: Promise<unknown>) {
  try {
    await operation
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('Expected the operation to reject')
}

async function checkWebhookAccess(shop: Shop) {
  const disabledChallenges = []
  const disabledNotifications = []
  const disabledDbCalls = []

  const wake = vi.fn()
  const get = vi.fn(() => db)
  const route = (req: Request) => requestApi(req, secrets, (run) => run(get()), wake)
  const challenge = new Request(`${url}?hub.mode=subscribe&hub.verify_token=challenge-token&hub.challenge=12345`)
  const observedChallenge = await (await route(challenge)).text()
  const missingToken = (await route(new Request(url))).status
  const forgedSignature = (await route(post(delivery(shop.accountId, 'c', 'pricing'), 'wrong'))).status
  const malformedPayload = (await route(post({ object: 'page' }))).status
  const invalidRequestsDbCalls = get.mock.calls.length
  const unlinkedStatus = (await route(post(delivery('unlinked', 'c', 'pricing')))).status
  // Missing either Meta secret turns the endpoint off before any database access.
  const partial = [
    {},
    { INSTAGRAM_APP_SECRET: secrets.INSTAGRAM_APP_SECRET },
    { INSTAGRAM_VERIFY_TOKEN: secrets.INSTAGRAM_VERIFY_TOKEN },
  ]
  for (const env of partial) {
    const off = vi.fn(() => {
      throw new Error('Unexpected database access')
    })
    disabledChallenges.push((await requestApi(challenge.clone(), env, off, wake)).status)
    disabledNotifications.push(
      (await requestApi(post(delivery(shop.accountId, 'c', 'pricing')), env, off, wake)).status,
    )
    disabledDbCalls.push(off.mock.calls.length)
  }
  const wakeCount = wake.mock.calls.length
  const hasInboxJob = await shop.incoming()
  const health = (connect: WithDatabase) => requestApi(new Request(new URL('/api/health', url)), {}, connect, wake)
  const healthyStatus = (await health(withDatabase)).status
  const offlineStatus = (
    await health(async () => {
      throw new Error('offline')
    })
  ).status

  return {
    challenge: observedChallenge,
    missingToken,
    forgedSignature,
    malformedPayload,
    invalidRequestsDbCalls,
    unlinkedStatus,
    disabledChallenges,
    disabledNotifications,
    disabledDbCalls,
    wakeCount,
    hasInboxJob,
    healthyStatus,
    offlineStatus,
  }
}

async function deliverGuide(shop: Shop) {
  const notificationStatuses: number[] = []
  const consumedNotifications: boolean[] = []

  const wake = vi.fn()
  const notify = async (id: string, text: string, dm = false) => {
    const response = await requestApi(post(delivery(shop.accountId, id, text, dm)), secrets, withDatabase, wake)
    notificationStatuses.push(response.status)
    consumedNotifications.push(await shop.incoming())
  }
  const sent: unknown[] = []
  const request: typeof fetch = async (input, init) => {
    const body = await new Request(input, init).json()
    sent.push(body)
    if (!body.recipient) return Response.json({ id: 'reply-id' })
    return Response.json({ message_id: `receipt-${sent.length}`, recipient_id: 'mia' })
  }
  await notify('bad', 'priced')
  const unmatchedDelivery = await shop.outgoing(request)
  await notify('good', 'Can I get PRICING please?')
  await notify('good', 'Can I get PRICING please?')
  const concurrentDeliveries = (await Promise.all([shop.outgoing(request), shop.outgoing(request)])).filter(Boolean)
  const promptDelivery = await shop.outgoing(request)
  const initialMessages = [...sent]
  const waiting = await shop.run()
  const promptStatus = waiting.status
  await notify('invalid', 'mia@', true)
  const afterInvalidEmail = await shop.run()
  await notify('valid', 'My email is mia@example.org', true)
  await notify('valid', 'My email is mia@example.org', true)
  const guideDelivery = await shop.outgoing(request)
  const duplicateDelivery = await shop.outgoing(request)

  const guideMessage = sent[2]

  const wakeCount = wake.mock.calls.length

  return {
    waiting,
    notificationStatuses,
    consumedNotifications,
    unmatchedDelivery,
    concurrentDeliveries,
    promptDelivery,
    initialMessages,
    promptStatus,
    afterInvalidEmail,
    guideDelivery,
    duplicateDelivery,
    messages: sent,
    guideMessage,
    wakeCount,
  }
}

async function dequeueCompetingComment(shop: Shop) {
  await receiveEvent(db, shop.comment)
  await requestApi(post(delivery(shop.accountId, 'competing', 'pricing')), secrets, withDatabase, () => {})
  await shop.outgoing(async () => Response.json({ error: { code: 10 } }, { status: 400 }))
  const originalStatus = (await shop.run()).status
  const consumedComment = await shop.incoming()
  const queuedReply = await read(db, 'outbox', shop.tenant_id)

  return { originalStatus, consumedComment, queuedReply }
}

async function retryThrottledGuide(shop: Shop) {
  const [run] = await receiveEvent(db, shop.comment)
  await shop.outgoing(async () => Response.json({ id: 'posted' }))
  await shop.outgoing(async () => Response.json({ message_id: 'question', recipient_id: 'mia' }))
  await receiveEvent(db, {
    type: 'dm.received',
    accountId: shop.accountId,
    contactId: 'mia',
    eventId: 'email',
    occurredAt: Date.now(),
    text: 'mia@example.org',
  })
  await shop.outgoing(async () => Response.json({ error: { code: 4 } }, { status: 429 }))
  await publish(db, 'outbox', { tenant_id: shop.tenant_id, conversation_id: run.id, step_index: 4, attempts: 0 })
  const send = vi.fn(async () => Response.json({ message_id: 'guide', recipient_id: 'mia' }))
  const staleJob = await shop.outgoing(send)
  const earlySends = send.mock.calls.length
  await visible(shop.tenant_id, 'outbox')
  const scheduledJob = await shop.outgoing(send)
  const scheduledSends = send.mock.calls.length

  return { staleJob, earlySends, scheduledJob, scheduledSends }
}

async function exhaustRetries(shop: Shop) {
  const processedAttempts = []
  const earlyRetries = []
  const delayedCounts = []
  const delays = []

  await receiveEvent(db, shop.comment)
  const reject = vi.fn(async () => Response.json({ error: { code: 4 } }, { status: 429 }))
  for (let attempt = 1; attempt <= 4; attempt++) {
    processedAttempts.push(await shop.outgoing(reject))
    earlyRetries.push(await shop.outgoing(reject))
    if (attempt < 4) {
      const messages = await outboxDelays(db, shop.tenant_id)
      delayedCounts.push(messages.length)
      delays.push(messages[0].delay)

      await visible(shop.tenant_id, 'outbox')
    }
  }
  const rejectionCount = reject.mock.calls.length

  return { processedAttempts, earlyRetries, delayedCounts, delays, rejectionCount }
}

async function rejectQuestion(shop: Shop) {
  await receiveEvent(db, shop.comment)
  await shop.outgoing()
  const reject = vi.fn(async () => Response.json({ error: { code: 10 } }, { status: 403 }))
  await shop.outgoing(reject)
  const rejectionCount = reject.mock.calls.length
  const failedConversation = await shop.run()
  const failedActions = await shop.actions()
  const redelivery = await receiveEvent(db, shop.comment)
  const nextDelivery = await shop.outgoing()

  return { rejectionCount, failedConversation, failedActions, redelivery, nextDelivery }
}

async function loseReceipt(shop: Shop) {
  await receiveEvent(db, shop.comment)
  const lost = vi.fn(async () => {
    await visible(shop.tenant_id, 'outbox')
    await shop.outgoing(lost)
    throw new Error('connection closed after acceptance')
  })
  await shop.outgoing(lost)
  const lostRequests = lost.mock.calls.length
  const redelivery = await shop.outgoing(lost)
  const uncertainActions = await shop.actions()

  return { lostRequests, redelivery, uncertainActions }
}

async function raceWorkers(shop: Shop) {
  const { tenant_id, comment, incoming, outgoing, graph } = shop
  await Promise.all([
    publish(db, 'inbox', { tenant_id, event: comment }),
    publish(db, 'inbox', { tenant_id, event: comment }),
  ])
  const inboxClaims = await Promise.all([incoming(), incoming()])
  const runs = await conversations(db, tenant_id)

  await publish(db, 'outbox', { tenant_id, conversation_id: runs[0].id, step_index: 1, attempts: 0 })
  const send = vi.fn(graph.request)
  const outboxClaims = await Promise.all([outgoing(send), outgoing(send)])
  const sendCount = send.mock.calls.length

  return { inboxClaims, conversations: runs, outboxClaims, sendCount }
}

async function recoverLostPrompt(shop: Shop) {
  const historyResults = []
  const uncertainPrompts = []
  const pendingConversations = []
  const prematureSends = []
  const immediateRechecks = []

  const { tenant_id, graph, sentAt } = shop
  await receiveEvent(db, shop.comment)
  await shop.outgoing()
  await shop.outgoing(async (...args) => {
    await graph.request(...args)
    throw new Error('connection reset after acceptance')
  })
  const deliveries = await graph.deliveries()

  const promptId = String(deliveries[1].id)
  const { expires_at } = await shop.run()

  await setAttempt(db, tenant_id, sentAt, 2)
  const history = vi
    .fn(graph.request)
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ data: [] }))
  for (let i = 0; i < 2; i++) {
    historyResults.push(await shop.recover(history))
    uncertainPrompts.push((await shop.actions())[1])
    pendingConversations.push(await shop.run())
    prematureSends.push(await shop.outgoing())
    immediateRechecks.push(await shop.recover(history))
    await ageHistoryCheck(db, tenant_id, 2)
  }
  const results = await Promise.all([shop.recover(history), shop.recover(history)])
  const matchedHistory = results.flat()
  const historyMethods = new Set(history.mock.calls.map(([, init]) => init?.method))
  const acceptedPrompt = (await shop.actions())[1]
  const resumedConversation = await shop.run()
  await shop.answer(promptId)
  const firstDelivery = await shop.outgoing()
  const duplicateDelivery = await shop.outgoing()

  return {
    promptId,
    initialDeliveries: deliveries,
    deadline: expires_at,
    historyResults,
    uncertainPrompts,
    pendingConversations,
    prematureSends,
    immediateRechecks,
    matchedHistory,
    historyMethods,
    acceptedPrompt,
    resumedConversation,
    firstDelivery,
    duplicateDelivery,
  }
}

async function recoverGuide(shop: Shop, { attempts, ambiguous }: { attempts: number; ambiguous: boolean }) {
  const earlyRetry = []

  const { tenant_id, accountId, graph, sentAt } = shop
  await receiveEvent(db, shop.comment)
  await shop.outgoing()
  await shop.outgoing()
  await shop.answer()
  if (attempts === 2) {
    await shop.outgoing(async () => new Response(null, { status: 429 }))
    earlyRetry.push(await shop.outgoing())
    await visible(tenant_id, 'outbox')
  }
  await shop.outgoing(async (...args) => {
    await graph.request(...args)
    return new Response(null, { status: 503 })
  })
  const pending = (await shop.actions())[2]

  const delivered = await graph.deliveries()

  const guidePayload = delivered[2].body
  if (ambiguous) await instagramGraph(accountId, 'test-token', graph.request).sendMessage('mia', guide)
  const { attemptedAt, retriedAt } = attemptTimes(sentAt, attempts)
  await setAttempt(db, tenant_id, attemptedAt, 4, retriedAt)
  const recovery = await shop.recover()
  const action = (await shop.actions())[2]
  const run = await shop.run()
  const duplicateDelivery = await shop.outgoing()

  return {
    earlyRetry,
    pending,
    initialDeliveries: delivered,
    guidePayload,
    duplicateDelivery,
    recovery,
    recoveredAction: action,
    recoveredStatus: run.status,
  }
}

async function disableDuringSend(shop: Shop) {
  await receiveEvent(db, shop.comment)
  await shop.outgoing(async (...args) => {
    const receipt = await shop.graph.request(...args)
    await commit(db, { type: 'toggle', ...shop.key, enabled: false })
    return receipt
  })
  const cancelledConversation = await shop.run()
  const nextDelivery = await shop.outgoing()

  return { cancelledConversation, nextDelivery }
}

async function interruptTransition(shop: Shop) {
  const stagedJob: unknown[] = []

  await publish(db, 'inbox', { tenant_id: shop.tenant_id, event: shop.comment })
  const interruption = await rejection(
    atomic(db, async (trx) => {
      const row = await read(db, 'inbox', shop.tenant_id, trx)
      await receiveEvent(db, row.message.event, undefined, trx)
      stagedJob.push(await read(db, 'outbox', shop.tenant_id, trx))
      throw new Error('interrupted')
    }),
  )
  const committedJob = await read(db, 'outbox', shop.tenant_id)
  const retriedJob = await shop.incoming()

  return { interruption, stagedJob, committedJob, retriedJob }
}

async function deliverEarlyReply(shop: Shop, { cancel }: { cancel: boolean }) {
  const { tenant_id } = shop
  const [run] = await receiveEvent(db, shop.comment)
  await shop.outgoing(async () => Response.json({ id: 'posted' }))
  const key = { tenant_id, conversation_id: run.id, step_index: 2 }
  const claim = (await claimAction(db, key))!
  const event: InstagramEvent = {
    type: 'dm.received',
    contactId: 'mia',
    accountId: shop.accountId,
    eventId: 'early',
    replyTo: 'question',
    text: 'mia@example.org',
    occurredAt: Date.now(),
  }
  await publish(db, 'inbox', { tenant_id, event })
  const initialRead = await shop.incoming()
  const pendingStep = (await shop.run()).step_index
  if (cancel) await commit(db, { type: 'toggle', ...shop.key, enabled: false })
  await finishAction(db, claim, { resultId: 'question' })
  await visible(tenant_id, 'inbox')
  const retryRead = await shop.incoming()
  const conversation = await shop.run()
  const observedInteractions = await interactions(db, tenant_id)
  const send = vi.fn(async () => Response.json({ message_id: 'guide', recipient_id: 'mia' }))
  // The manually confirmed question still has its original queue entry.
  const promptJob = await shop.outgoing(send)
  const guideJob = await shop.outgoing(send)
  const observedSends = send.mock.calls.length

  return {
    initialRead,
    pendingStep,
    retryRead,
    conversation,
    interactions: observedInteractions,
    promptJob,
    guideJob,
    sends: observedSends,
  }
}

async function restartWorker() {
  const directory = await mkdtemp(join(tmpdir(), 'bloatato-restart-'))
  let disk = await openConsole(directory)
  try {
    const { tenant_id, accountId, graph, sentAt } = await createShop(disk)
    const env = { ...secrets, INSTAGRAM_TOKENS: JSON.stringify({ [accountId]: 'test-token' }) }
    const receive = () =>
      requestApi(
        post(delivery(accountId, 'c', 'pricing')),
        env,
        (run) => run(disk),
        () => {},
      )
    const webhookStatus = (await receive()).status
    await disk.destroy()
    disk = await openConsole(directory)
    // Lose the worker's database connection after publication but before receipt + ack.
    const interrupt: typeof fetch = async (...args) => {
      const receipt = await graph.request(...args)
      await disk.destroy()
      return receipt
    }
    const interruption = await rejection(runJobs(disk, env, false, interrupt))
    disk = await openConsole(directory)
    const [published] = await graph.deliveries()

    const stranded = await setAttempt(disk, tenant_id, sentAt)

    await visible(tenant_id, 'outbox', disk)
    const calls: string[] = []
    const request: typeof fetch = async (input, init) => {
      const req = new Request(input, init)
      calls.push(`${req.method} ${new URL(req.url).pathname}`)
      return graph.request(req)
    }
    await runJobs(disk, env, false, request)
    const callsBeforeRecovery = [...calls]
    await runJobs(disk, env, true, request)
    await receive()
    await runJobs(disk, env, true, request)

    const delivered = await graph.deliveries()

    const actions = await tenantActions(disk, tenant_id)
    const observedConversations = await conversations(disk, tenant_id)

    return {
      accountId,
      webhookStatus,
      interruption,
      published,
      stranded,
      callsBeforeRecovery,
      recoveryCalls: calls,
      deliveries: delivered,
      actions,
      conversations: observedConversations,
    }
  } finally {
    await disk.destroy()
    await rm(directory, { recursive: true, force: true })
  }
}

async function expirePendingReply(shop: Shop) {
  const { tenant_id, accountId } = shop
  await receiveEvent(db, shop.comment)
  await shop.outgoing(async () => Response.json({ id: 'sent' }))
  await shop.outgoing(async () => Response.json({ message_id: 'prompt', recipient_id: 'mia' }))
  const { automationId } = await commit(db, {
    type: 'automation',
    tenant_id,
    draft_config: {
      ...config,
      steps: [
        { kind: 'trigger', type: 'dm.received' },
        { kind: 'action', type: 'dm.send', text: 'Hello' },
      ],
    },
  })
  const key = { tenant_id, id: automationId, revision: 1 }
  await commit(db, { ...key, type: 'approve', runs: [{ input: 'Hi', replies: [] }] })
  await commit(db, { ...key, type: 'toggle', enabled: true })
  await expireConversations(db, tenant_id)
  await publish(db, 'inbox', {
    tenant_id,
    event: {
      type: 'dm.received',
      accountId,
      eventId: 'late',
      contactId: 'mia',
      replyTo: 'prompt',
      occurredAt: Date.now(),
      text: 'mia@example.org',
    },
  })
  const consumedReply = await shop.incoming()

  const queuedReply = await read(db, 'outbox', tenant_id)

  return { consumedReply, queuedReply }
}

async function raceReplies(shop: Shop) {
  const waiting = await askForEmail(shop)
  await enqueueEvents(db, [email(shop, 'one'), email(shop, 'two')])
  const reads = await Promise.all([shop.incoming(), shop.incoming()])
  const firstGuide = await shop.outgoing()
  const duplicateGuide = await shop.outgoing()

  const guides = (await shop.graph.deliveries()).slice(2)

  return { waiting, reads, firstGuide, duplicateGuide, guides }
}

async function expireQueuedReply(shop: Shop) {
  const { tenant_id } = shop
  const waiting = await askForEmail(shop)
  const { automationId } = await commit(db, {
    type: 'automation',
    tenant_id,
    draft_config: {
      name: 'Welcome',
      cover: 0,
      steps: [
        { kind: 'trigger', type: 'dm.received' },
        { kind: 'action', type: 'dm.send', text: 'Hello' },
      ],
    },
  })
  const key = { tenant_id, id: automationId, revision: 1 }
  await commit(db, { ...key, type: 'approve', runs: [{ input: 'Hi', replies: [] }] })
  await commit(db, { ...key, type: 'toggle', enabled: true })
  await enqueueEvents(db, [email(shop, 'queued')])
  await expireConversations(db, tenant_id)
  const processed = await shop.incoming()

  return { waiting, processed }
}

async function replaceConversation(shop: Shop) {
  const first = await askForEmail(shop)
  await enqueueEvents(db, [email(shop, 'old')])
  await expireConversations(db, shop.tenant_id)
  const [next] = await receiveEvent(db, { ...shop.comment, eventId: 'next' })
  const nextId = next.id
  await shop.outgoing()
  await shop.outgoing()
  await shop.incoming()

  return { first, next, nextId }
}

async function raceReceipts(shop: Shop) {
  for (const contactId of ['mia', 'leo']) {
    const [run] = await receiveEvent(db, { ...shop.comment, contactId, eventId: contactId })
    await claimAction(db, { tenant_id: shop.tenant_id, conversation_id: run.id, step_index: 1 })
  }
  await setAttempt(db, shop.tenant_id, shop.sentAt)
  const candidates = await deliveryCandidates(db, shop.accountId)

  const outcomes = await Promise.all(
    candidates.map((candidate) =>
      recordDeliveryHistory(db, shop.accountId, candidate, { status: 'matched', resultId: 'shared' }),
    ),
  )
  const observedOutcomes = outcomes.sort()
  const actions = await shop.actions()
  const acceptedReceipts = actions.filter((a) => a.result_id === 'shared')
  const prompts = actions.filter((a) => a.step_index === 2)

  return { candidates, outcomes: observedOutcomes, acceptedReceipts, prompts }
}

async function raceLastSlot(shop: Shop) {
  await enqueueEvents(db, [shop.comment, { ...shop.comment, eventId: 'concurrent' }])
  await Promise.all([shop.incoming(), shop.incoming()])
  const observedConversations = await conversations(db, shop.tenant_id)
  const observedActions = await shop.actions()
  await shop.outgoing()
  await shop.outgoing()
  await shop.answer()
  await shop.outgoing()
  const finalStatus = (await shop.run()).status
  await enqueueEvents(db, [{ ...shop.comment, eventId: 'over-limit' }])
  await shop.incoming()

  return { conversations: observedConversations, actions: observedActions, finalStatus }
}

async function disableBeforeRetry(shop: Shop) {
  await receiveEvent(db, shop.comment)
  await shop.outgoing(async () => new Response(null, { status: 429 }))
  const delays = await outboxDelays(db, shop.tenant_id)
  await commit(db, { ...shop.key, type: 'toggle', enabled: false })
  await visible(shop.tenant_id, 'outbox')
  const drained = await shop.outgoing()

  return { delays, drained }
}

async function competeAcrossPosts(shop: Shop) {
  await receiveEvent(db, shop.comment)
  await enqueueEvents(db, [{ ...shop.comment, type: 'comment.received', mediaId: 'second-post', eventId: 'second' }])
  await shop.incoming()
  await shop.outgoing()
  await shop.outgoing()
}

async function answerDuringBackoff(shop: Shop) {
  await rejectPrompt(shop)
  await shop.answer()
  const observedInteractions = await interactions(db, shop.tenant_id)
  await visible(shop.tenant_id, 'outbox')
  await shop.outgoing()

  return { interactions: observedInteractions }
}

async function delayDuringRetry(shop: Shop) {
  await rejectPrompt(shop)
  await visible(shop.tenant_id, 'outbox')
  await shop.outgoing()
  const retry = new Date(Date.now() - 10000)
  await setAttempt(db, shop.tenant_id, shop.sentAt, 2, retry)
  await enqueueEvents(db, [{ ...email(shop, 'late'), occurredAt: retry.getTime() - 1 }])
  await shop.incoming()
  const pendingStatus = (await shop.run()).status
  const prematureSend = await shop.outgoing()
  await shop.answer()
  await shop.outgoing()

  return { pendingStatus, prematureSend }
}

async function replyAcrossAccounts(shop: Shop) {
  const statuses = []
  const interactionCounts = []
  const guidePaths = []

  const other = await createShop(db)
  for (const account of [shop, other]) await askForEmail(account)
  await enqueueEvents(db, [email(shop, 'same'), email(other, 'same')])
  await shop.incoming()
  await shop.outgoing()
  const otherStatus = (await other.run()).status
  await other.incoming()
  await other.outgoing()
  for (const account of [shop, other]) {
    statuses.push((await account.run()).status)
    interactionCounts.push((await interactions(db, account.tenant_id)).length)
    guidePaths.push((await account.graph.deliveries()).slice(2))
  }

  return { shop, other, otherStatus, statuses, interactionCounts, guidePaths }
}

async function sendMixedBatch(shop: Shop) {
  const change = (id: string) => ({
    field: 'comments',
    value: { id, from: { id }, media: { id: 'post' }, text: 'pricing' },
  })
  const wake = vi.fn()
  const request = post({
    object: 'instagram',
    entry: [
      {
        id: shop.accountId,
        changes: [change('mia'), { field: 'comments', value: { id: 'broken' } }, { field: 'likes' }, change('leo')],
      },
    ],
  })
  const webhookStatus = (await requestApi(request, secrets, withDatabase, wake)).status
  const wakeCount = wake.mock.calls.length
  await shop.incoming()
  await shop.incoming()
  const extraRead = await shop.incoming()
  const eventIds = (await interactions(db, shop.tenant_id)).map((i) => i.event_id).sort()

  return { webhookStatus, wakeCount, extraRead, eventIds }
}

async function reuseReceipt(shop: Shop) {
  await askForEmail(shop)
  const [, prompt] = await shop.actions()
  const promptReceipt = prompt.result_id
  await shop.answer()
  await shop.outgoing(async () => Response.json({ message_id: prompt.result_id, recipient_id: 'mia' }))
  const receiptOwners = (await shop.actions()).filter((a) => a.result_id === prompt.result_id)
  const finalStatus = (await shop.run()).status
  const extraSend = await shop.outgoing()

  return { promptReceipt, receiptOwners, finalStatus, extraSend }
}

async function misdirectReceipt(shop: Shop) {
  await askForEmail(shop)
  await shop.answer()
  await shop.outgoing(async () => Response.json({ message_id: 'wrong', recipient_id: 'leo' }))
  const guideAction = (await shop.actions()).at(-1)
  const finalStatus = (await shop.run()).status
  const extraSend = await shop.outgoing()

  return { guideAction, finalStatus, extraSend }
}

async function restartAfterAcceptance({ step }: { step: number }) {
  const methods = []

  const directory = await mkdtemp(join(tmpdir(), 'bloatato-dm-restart-'))
  let disk = await openConsole(directory)
  try {
    const shop = await createShop(disk)
    const { tenant_id, accountId, graph, sentAt } = shop
    await receiveEvent(disk, shop.comment)
    await shop.outgoing()
    if (step === 4) {
      await shop.outgoing()
      await shop.answer()
    }
    const interruption = await rejection(
      shop.outgoing(async (...args) => {
        const accepted = await graph.request(...args)
        await disk.destroy()
        return accepted
      }),
    )
    const delivered = await graph.deliveries()

    disk = await openConsole(directory)
    const stranded = await setAttempt(disk, tenant_id, sentAt, step)
    await visible(tenant_id, 'outbox', disk)
    const requests = vi.fn(graph.request)
    const env = { INSTAGRAM_TOKENS: JSON.stringify({ [accountId]: 'test-token' }) }
    await runJobs(disk, env, true, requests)
    await runJobs(disk, env, true, requests)
    const requestCount = requests.mock.calls.length
    for (const args of requests.mock.calls) methods.push(new Request(...args).method)
    const observedDeliveries = await graph.deliveries()
    const recoveredAction = (await tenantActions(disk, tenant_id)).at(-1)
    const observedConversations = await conversations(disk, tenant_id)
    const observedPendingJobs = await pendingJobs(disk, tenant_id)

    return {
      interruption,
      initialDeliveries: delivered,
      stranded,
      requestCount,
      methods,
      deliveries: observedDeliveries,
      recoveredAction,
      conversations: observedConversations,
      pendingJobs: observedPendingJobs,
    }
  } finally {
    await disk.destroy()
    await rm(directory, { recursive: true, force: true })
  }
}

function attemptTimes(sentAt: Date, attempts: number) {
  // Keep any rejected attempt outside the delivery window.
  if (attempts === 2) return { attemptedAt: new Date(sentAt.getTime() - 120_000), retriedAt: sentAt }
  return { attemptedAt: sentAt }
}

function email(shop: Shop, eventId: string): InstagramEvent {
  return {
    accountId: shop.accountId,
    contactId: shop.comment.contactId,
    eventId,
    type: 'dm.received',
    text: 'mia@example.org',
    occurredAt: Date.now(),
  }
}

async function askForEmail(shop: Shop) {
  await receiveEvent(db, shop.comment)
  await shop.outgoing()
  await shop.outgoing()
  const run = await shop.run()
  if (run.status !== 'waiting') throw new Error('Expected a waiting conversation')
  return run
}

async function rejectPrompt(shop: Shop) {
  await receiveEvent(db, shop.comment)
  await shop.outgoing()
  await shop.outgoing(async () => new Response(null, { status: 429 }))
  const actions = await shop.actions()
  if (
    actions.length !== 2 ||
    actions[0].status !== 'accepted' ||
    actions[1].status !== 'pending' ||
    actions[1].attempts !== 1
  )
    throw new Error('Expected a rejected prompt awaiting its first retry')
}
