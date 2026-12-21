import type { SandboxMessage, Step } from '@bloatato/contracts'
import { commit } from '@bloatato/database'
import { actions, conversations, expireConversations, interactions, seedProfile } from '@bloatato/database/fixtures'
import { openConsole } from '@bloatato/database/local'
import { enqueueEvents, pendingJobs } from '@bloatato/database/queue'
import { sandboxTenant, testHistory } from '@bloatato/database/sandbox'
import { instagramGraph } from '@bloatato/instagram'
import { drainTestTenant, processInbox, processOutbox, runJobs } from '@bloatato/worker/jobs'
import { expect, onTestFinished, test, vi } from 'vitest'
import { api, type WithDatabase } from '../src/http.ts'

// This reply satisfies both the original trigger and the pending question.
const reply = { step_index: 2, text: 'pricing mia@example.org' }

test('a timely reply matching both rules completes the original conversation once', async () => {
  const env = new TestEnv()
  await env.setupConversation()

  await env.sendReply()
  await env.sendReply()

  expect(env.getStatuses()).toEqual([200, 200])
  expect(await env.getReplies()).toMatchObject(
    Array(2).fill({ index: 4, test: { conversation_id: env.getConversationId(), status: 'completed', next: null } }),
  )
  expect(await env.getConversations()).toHaveLength(1)
  expect(await env.getActions()).toHaveLength(2)
  expect(await env.getPendingJobs()).toBe(0)
})

test('a late reply matching the opening rule is consumed without starting another conversation', async () => {
  const env = new TestEnv()
  await env.setupConversation()
  await env.setupExpiration()

  await env.sendReply({ text: 'pricing mia@example.org' })

  expect(await env.getConversations()).toMatchObject([{ id: env.getConversationId(), status: 'expired' }])
  expect(await env.getActions()).toHaveLength(1)
  expect(await env.getRequestOutcome()).toEqual({ statuses: [200], pendingJobs: 0 })
})

test('a new sandbox session can start after a queued reply expires', async () => {
  const env = new TestEnv()
  await env.setupConversation()
  await env.setupExpiration({ queued: true })

  await env.startSession()

  expect(env.getStatus()).toBe(200)
  expect(await env.getReply()).toMatchObject({ test: { status: 'waiting' } })
  expect(await env.getReplyConversationId()).not.toBe(env.getConversationId())
  expect(await env.getPendingJobs()).toBe(0)
})

test('an expired sandbox reply cannot block the general worker from processing another profile', async () => {
  const env = new TestEnv()
  await env.setupConversation()
  await env.setupExpiration({ queued: true })
  await env.setupOtherProfile()

  await env.processJobs()

  expect(env.getQueuedCount()).toBe(1)
  expect(await env.getLiveInteractions()).toMatchObject([{ event_id: 'other-dm' }])
  expect(await env.getLiveJobs()).toBe(0)
  expect(await env.getPendingJobs()).toBe(0)
})

test('retrying the opening message after a missed reply preserves the original conversation', async () => {
  const env = new TestEnv()
  await env.setupConversation()
  await env.setupMissedReply({ text: 'wrong' })

  await env.retryOpening()

  expect(env.getStatuses()).toEqual([200, 200])
  expect(await env.getReply()).toMatchObject({
    index: 2,
    test: { conversation_id: env.getConversationId(), status: 'waiting' },
  })
  expect(await env.getHistory()).toEqual(env.getBefore())
  expect(await env.getActions()).toHaveLength(1)
  expect(await env.getPendingJobs()).toBe(0)
})

test('retrying an older unmatched reply at the same step leaves the timeline unchanged', async () => {
  const env = new TestEnv()
  await env.setupConversation()
  await env.setupMissedReply({ text: 'not an email', followUp: 'still missing' })

  await env.sendReply({ text: 'not an email' })

  expect(env.getStatuses()).toEqual([200, 200, 200])
  expect(env.getOriginalEvents()).toEqual(['matched', 'accepted', 'unmatched', 'unmatched'])
  expect(await env.getStep()).toBe(env.getOriginalIndex())
  expect(await env.getHistory()).toEqual(env.getBefore())
  expect(await env.getInteractions()).toHaveLength(3)
  expect(await env.getActions()).toHaveLength(1)
  expect(await env.getPendingJobs()).toBe(0)
})

test('an expired reply that misses the opening rule returns no actionable step', async () => {
  const env = new TestEnv()
  await env.setupConversation()
  await env.setupExpiration()

  await env.sendReply({ text: 'mia@example.org' })

  expect(env.getStatus()).toBe(200)
  expect(await env.getReply()).toMatchObject({
    test: { conversation_id: env.getConversationId(), status: 'expired', next: null },
  })
  expect(await env.getStep()).toBeNull()
  expect(await env.getActions()).toHaveLength(1)
  expect(await env.getPendingJobs()).toBe(0)
})

test('ROB-21 two concurrent submissions of the same reply produce one action', async () => {
  const env = new TestEnv()
  await env.setupConversation()

  await env.submitConcurrently()

  expect(env.getStatuses()).toEqual([200, 200])
  expect(await env.getReplies()).toMatchObject(
    Array(2).fill({ index: 4, test: { conversation_id: env.getConversationId(), status: 'completed' } }),
  )
  expect(await env.getInteractions()).toHaveLength(2)
  expect(await env.getActions()).toMatchObject([
    { step_index: 1, attempts: 1 },
    { step_index: 3, attempts: 1 },
  ])
  expect(await env.getPendingJobs()).toBe(0)
})

test('ROB-22 changing text under the same event ID is rejected without mutating the timeline', async () => {
  const env = new TestEnv()
  await env.setupConversation()
  await env.setupMissedReply({ text: 'wrong' })

  await env.sendReply({ text: 'pricing mia@example.org' })

  expect(await env.getHistory()).toEqual(env.getBefore())
  expect(await env.getActions()).toHaveLength(1)
  expect(await env.getRequestOutcome()).toEqual({ statuses: [200, expect.toBeOneOf([400, 409])], pendingJobs: 0 })
})

test('ROB-23 a session cannot be borrowed by another tenant with a valid automation', async () => {
  const env = new TestEnv()
  await env.setupConversation()

  await env.borrowSession({ sameTenant: false })

  expect(env.getStatus()).toBe(400)
  expect(await env.getResponseText()).not.toContain(env.getConversationId())
  expect(await env.getOtherHistory()).toEqual([])
  expect(await env.getHistory()).toEqual(env.getBefore())
})

test('ROB-24 a different automation cannot take over a session in the same tenant', async () => {
  const env = new TestEnv()
  await env.setupConversation()

  await env.borrowSession({ sameTenant: true })
  await env.resumeOriginalSession()

  expect(env.getOtherAutomationId()).not.toBe(env.getAutomationId())
  expect(env.getStatuses()).toEqual([400, 200])
  expect(env.getHistoryAfterConflict()).toEqual(env.getBefore())
})

test('ROB-25 switching usernames requires a fresh session', async () => {
  const env = new TestEnv()
  await env.setupConversation()

  await env.changeUsername({ username: 'leo' })

  expect(env.getStatuses()).toEqual([400, 200])
  expect(await env.getHistory()).toEqual(env.getBefore())
  expect(await env.getReply()).toMatchObject({ test: { username: 'leo', status: 'waiting' } })
})

test.each(['edit', 'archive'])('ROB-26 reject sandbox replies after an automation %s', async (mode) => {
  const env = new TestEnv()
  await env.setupConversation()

  await env.changeAutomation({ mode })
  await env.sendReply()

  expect(env.getStatus()).toBe(400)
  expect(await env.getHistory()).toEqual(env.getBefore())
  expect(await env.getPendingJobs()).toBe(0)
})

test('ROB-27 losing a successful response and retrying returns the committed result unchanged', async () => {
  const env = new TestEnv()
  await env.setupConversation()

  await env.loseReplyResponse()
  await env.sendReply()

  expect(env.getStatuses()).toEqual([200, 200])
  expect(await env.getReply()).toEqual({ index: 4, test: env.getBefore()[0] })
  expect(await env.getInteractions()).toHaveLength(2)
  expect(await env.getActions()).toHaveLength(2)
})

test('ROB-28 an incomplete drain leaves the event queued for a safe retry', async () => {
  const env = new TestEnv()
  await env.setupConversation()

  await env.deferDrain()
  await env.sendReply()

  expect(env.getStatuses()).toEqual([503, 200])
  expect(await env.getReply({ attempt: 0 })).toMatchObject({ error: expect.stringContaining('processing') })
  expect(env.getLastEventStatus()).toBe('queued')
  expect(env.getQueuedCount()).toBe(1)
  expect(await env.getReply()).toMatchObject({ index: 4, test: { status: 'completed' } })
  expect(await env.getPendingJobs()).toBe(0)
  expect(await env.getActions()).toHaveLength(2)
})

test('ROB-29 history filters by conversation before returning the latest 100 test sessions', {
  timeout: 30000,
}, async () => {
  const env = new TestEnv()
  await env.setupConversation()

  await env.openSessions({ count: 99, text: 'pricing' })
  await env.openSessions({ count: 1, text: 'hello' })

  expect(env.getStatuses()).toEqual(Array(100).fill(200))
  expect(await env.getReplyConversationId()).toBeNull()
  expect(await env.getRecentSessions()).toEqual(env.getSessions())
  expect(await env.getFilteredHistory()).toMatchObject([
    { session_id: env.getSessionId(), conversation_id: env.getConversationId() },
  ])
  expect(await env.getFilteredHistory({ latestSession: true })).toEqual([])
})

test('ROB-30 restarting completed simulations keeps each session and its actions independent', async () => {
  const env = new TestEnv()
  await env.setupConversation()

  await env.completeSessions({ count: 3 })

  expect(env.getStatuses()).toEqual(Array(5).fill(200))
  expect(await env.getDistinctConversations()).toBe(3)
  expect(await env.getConversationStatuses()).toEqual(['completed', 'completed', 'completed'])
  expect(await env.getActionStepsByConversation()).toEqual([
    [1, 3],
    [1, 3],
    [1, 3],
  ])
  expect(await env.getActions()).toHaveLength(6)
  expect(await env.getPendingJobs()).toBe(0)
})

test('ROB-31 a crash after session creation but before enqueue can be retried with the original IDs', async () => {
  const env = new TestEnv()
  await env.setupConversation()

  await env.interruptOpening()

  expect(env.getStatuses()).toEqual([500, 200])
  expect(env.getBefore()).toMatchObject([{ conversation_id: null, events: [{ status: 'requested' }] }])
  expect(env.getQueuedCount()).toBe(0)
  expect(await env.getReply()).toMatchObject({
    index: 2,
    test: { session_id: env.getFreshSessionId(), status: 'waiting' },
  })
  expect(await env.getConversations()).toHaveLength(2)
  expect(await env.getActions()).toHaveLength(2)
})

test('ROB-32 concurrent live and sandbox traffic with identical event and contact IDs stays isolated', async () => {
  const env = new TestEnv()
  await env.setupConversation()
  await env.setupLiveAutomation()

  await env.sendLiveAndSandboxMessages()

  expect(env.getInboxProcessed()).toBe(true)
  expect(env.getOutboxProcessed()).toBe(true)
  expect(env.getStatus()).toBe(200)
  expect(env.getSendCount()).toBe(1)
  expect(await env.getSentMessage()).toEqual({ recipient: { id: env.getSessionId() }, message: { text: 'Email?' } })
  expect(await env.getLiveConversations()).toMatchObject([{ status: 'waiting' }])
  expect(await env.getConversations()).toMatchObject([{ status: 'completed' }])
  expect(await env.getLiveActions()).toMatchObject([{ result_id: 'live-question' }])
  expect(await env.getOnlyTestReceipts()).toBe(true)
  expect(await env.getPendingJobs()).toBe(0)
  expect(await env.getLiveJobs()).toBe(0)
})

class TestEnv {
  private sandbox!: Awaited<ReturnType<typeof openSandbox>>
  private responses: Response[] = []
  private readonly replyId = crypto.randomUUID()
  private other: string = crypto.randomUUID()
  private readonly freshSession = crypto.randomUUID()
  private readonly request = vi.fn<typeof fetch>()
  private afterConflict!: Awaited<ReturnType<typeof testHistory>>
  private before!: Awaited<ReturnType<typeof testHistory>>
  private originalIndex?: number
  private otherAutomation?: string
  private readonly sessions: string[] = []
  private queued = 0
  private inbox = false
  private outbox = false

  async setupConversation() {
    this.sandbox = await openSandbox()
  }
  async setupExpiration({ queued = false }: { queued?: boolean } = {}) {
    if (queued) return this.sandbox.expireQueuedReply()
    await expireConversations(this.sandbox.db, sandboxTenant)
  }
  async setupOtherProfile() {
    const { db } = this.sandbox
    await seedProfile(db, this.other, 'other-account', false)
    this.queued = await enqueueEvents(db, [
      {
        accountId: 'other-account',
        contactId: 'leo',
        eventId: 'other-dm',
        type: 'dm.received',
        text: 'hello',
        occurredAt: Date.now(),
      },
    ])
  }
  async setupMissedReply({ text, followUp }: { text: string; followUp?: string }) {
    const { post } = this.sandbox
    const original = await post({ step_index: 2, text, event_id: this.replyId })
    this.responses.push(original)
    this.originalIndex = (await original.json()).index
    if (followUp) this.responses.push(await post({ step_index: 2, text: followUp }))
    await this.saveHistory()
  }
  private async saveHistory() {
    this.before = await this.sandbox.history()
  }
  async sendReply({ text = reply.text, username = 'mia' }: { text?: string; username?: string } = {}) {
    this.responses.push(await this.sandbox.post({ ...reply, event_id: this.replyId, text, username }))
  }
  async submitConcurrently() {
    const input = { ...reply, event_id: this.replyId }
    this.responses = await Promise.all([this.sandbox.post(input), this.sandbox.post(input)])
  }
  async startSession({ username = 'mia' }: { username?: string } = {}) {
    this.responses.push(await this.sandbox.post({ session_id: this.freshSession, username }))
  }
  async processJobs() {
    await runJobs(this.sandbox.db, {}, false)
  }
  async retryOpening() {
    this.responses.push(await this.sandbox.post({ event_id: this.sandbox.openingId }))
  }
  async borrowSession({ sameTenant }: { sameTenant: boolean }) {
    const { db, post, save, tenant_id } = this.sandbox
    if (!sameTenant) this.other = (await commit(db, { type: 'tenant', name: 'Other', handle: 'other' })).tenant_id
    let target = tenant_id
    if (!sameTenant) target = this.other
    this.otherAutomation = await save(target)
    await this.saveHistory()
    this.responses.push(await post({ ...reply, tenant_id: target, automation_id: this.otherAutomation }))
  }
  async resumeOriginalSession() {
    this.afterConflict = await this.getHistory()
    await this.sendReply()
  }
  getHistoryAfterConflict() {
    return this.afterConflict
  }
  getLastEventStatus() {
    return this.before[0].events.at(-1)?.status
  }
  async changeUsername({ username }: { username: string }) {
    await this.saveHistory()
    await this.sendReply({ username })
    await this.startSession({ username })
  }
  async changeAutomation({ mode }: { mode: string }) {
    const { db, tenant_id, automationId, draft_config } = this.sandbox
    const key = { tenant_id, id: automationId, revision: 1 }
    await this.saveHistory()
    if (mode === 'edit')
      await commit(db, { ...key, type: 'automation', draft_config: { ...draft_config, name: 'Updated' } })
    if (mode === 'archive') await commit(db, { ...key, type: 'archiveAutomation' })
  }
  async loseReplyResponse() {
    await this.sendReply()
    await this.responses[0].body?.cancel()
    await this.saveHistory()
  }
  async deferDrain() {
    this.responses.push(
      await this.sandbox.post({ ...reply, event_id: this.replyId }, async () =>
        Response.json({ pending: 1 }, { status: 202 }),
      ),
    )
    await this.saveHistory()
    this.queued = await this.getPendingJobs()
  }
  async openSessions({ count, text }: { count: number; text: string }) {
    for (let i = 0; i < count; i++) {
      const session_id = crypto.randomUUID()
      this.responses.push(await this.sandbox.post({ session_id, text }))
      this.sessions.unshift(session_id)
    }
  }
  async completeSessions({ count }: { count: number }) {
    for (let i = 0; i < count; i++) {
      let session_id = this.sandbox.session_id
      if (i > 0) {
        session_id = crypto.randomUUID()
        this.responses.push(await this.sandbox.post({ session_id }))
      }
      this.responses.push(await this.sandbox.post({ ...reply, session_id }))
    }
  }
  async interruptOpening() {
    const { post, db, tenant_id } = this.sandbox
    const input = { session_id: this.freshSession, event_id: this.replyId }
    this.responses.push(
      await post(input, undefined, async () => {
        throw new Error('connection lost before enqueue')
      }),
    )
    this.before = await testHistory(db, tenant_id, input.session_id)
    this.queued = await this.getPendingJobs()
    this.responses.push(await post(input))
  }
  async setupLiveAutomation() {
    const { db, save, session_id } = this.sandbox
    await seedProfile(db, this.other, 'live', false)
    const key = { tenant_id: this.other, id: await save(this.other), revision: 1 }
    await commit(db, { ...key, type: 'approve', runs: [{ input: 'pricing', replies: ['mia@example.org'] }] })
    await commit(db, { ...key, type: 'toggle', enabled: true })
    this.request.mockResolvedValue(Response.json({ message_id: 'live-question', recipient_id: session_id }))
  }
  private async processLiveMessage() {
    const { db, session_id } = this.sandbox
    await enqueueEvents(db, [
      {
        accountId: 'live',
        contactId: session_id,
        eventId: this.replyId,
        text: 'pricing',
        type: 'dm.received',
        occurredAt: Date.now(),
      },
    ])
    this.inbox = await processInbox(db, this.other)
    this.outbox = await processOutbox(db, () => instagramGraph('live', 'test-token', this.request), this.other)
  }
  async sendLiveAndSandboxMessages() {
    await Promise.all([this.sendReply(), this.processLiveMessage()])
  }

  async getRequestOutcome() {
    return { statuses: this.getStatuses(), pendingJobs: await this.getPendingJobs() }
  }
  getStatuses() {
    return this.responses.map((response) => response.status)
  }
  getStatus() {
    return this.responses.at(-1)!.status
  }
  getConversationId() {
    return this.sandbox.conversation.id
  }
  getAutomationId() {
    return this.sandbox.automationId
  }
  getOtherAutomationId() {
    return this.otherAutomation
  }
  getSessionId() {
    return this.sandbox.session_id
  }
  getFreshSessionId() {
    return this.freshSession
  }
  getOriginalIndex() {
    return this.originalIndex
  }
  getReply({ attempt = -1 }: { attempt?: number } = {}) {
    return this.responses.at(attempt)!.clone().json()
  }
  getReplies() {
    return Promise.all(this.responses.map((r) => r.clone().json()))
  }
  getResponseText() {
    return this.responses.at(-1)!.clone().text()
  }
  async getReplyConversationId() {
    return (await this.getReply()).test.conversation_id
  }
  async getStep() {
    return (await this.getReply()).index ?? null
  }
  getBefore() {
    return this.before
  }
  getOriginalEvents() {
    return this.before[0].events.map((e) => e.status)
  }
  getHistory() {
    return this.sandbox.history()
  }
  getOtherHistory() {
    return testHistory(this.sandbox.db, this.other, this.sandbox.session_id)
  }
  getConversations() {
    return conversations(this.sandbox.db, sandboxTenant)
  }
  getLiveConversations() {
    return conversations(this.sandbox.db, this.other)
  }
  getActions() {
    return actions(this.sandbox.db, sandboxTenant)
  }
  getLiveActions() {
    return actions(this.sandbox.db, this.other)
  }
  getInteractions() {
    return interactions(this.sandbox.db, sandboxTenant)
  }
  getLiveInteractions() {
    return interactions(this.sandbox.db, this.other)
  }
  getPendingJobs() {
    return pendingJobs(this.sandbox.db, sandboxTenant)
  }
  getLiveJobs() {
    return pendingJobs(this.sandbox.db, this.other)
  }
  getQueuedCount() {
    return this.queued
  }
  getSessions() {
    return this.sessions
  }
  private allSessions() {
    return testHistory(this.sandbox.db, this.sandbox.tenant_id)
  }
  async getRecentSessions() {
    return (await this.allSessions()).map((row) => row.session_id)
  }
  async getDistinctConversations() {
    return new Set((await this.allSessions()).map((row) => row.conversation_id)).size
  }
  async getConversationStatuses() {
    return (await this.allSessions()).map((row) => row.status)
  }
  getFilteredHistory({ latestSession = false }: { latestSession?: boolean } = {}) {
    let session: string | undefined
    if (latestSession) session = this.sessions[0]
    return testHistory(this.sandbox.db, this.sandbox.tenant_id, session, this.getConversationId())
  }
  async getActionStepsByConversation() {
    const actions = await this.getActions()
    return (await this.allSessions()).map(({ conversation_id }) =>
      actions.filter((action) => action.conversation_id === conversation_id).map((action) => action.step_index),
    )
  }
  getInboxProcessed() {
    return this.inbox
  }
  getOutboxProcessed() {
    return this.outbox
  }
  getSendCount() {
    return this.request.mock.calls.length
  }
  getSentMessage() {
    return new Request(...this.request.mock.calls[0]).json()
  }
  async getOnlyTestReceipts() {
    return (await this.getActions()).every((a) => a.result_id?.startsWith('test:'))
  }
}

async function openSandbox() {
  // A failed inbox transaction must not affect the next scenario.
  const db = await openConsole()
  onTestFinished(() => db.destroy())
  const { tenant_id } = await commit(db, { type: 'tenant', name: 'Shop', handle: 'shop' })
  const steps: Step[] = [
    { kind: 'trigger', type: 'dm.received', keyword: 'pricing' },
    { kind: 'action', type: 'dm.send', text: 'Email?' },
    { kind: 'trigger', type: 'dm.received', containsEmail: true },
    { kind: 'action', type: 'dm.send', text: 'Thanks!' },
  ]
  const draft_config = { name: 'Pricing', cover: 0, steps }
  async function save(tenant_id: string) {
    const saved = await commit(db, { type: 'automation', tenant_id, draft_config })
    return saved.automationId!
  }
  const automationId = await save(tenant_id)
  const session_id = crypto.randomUUID()
  const withDatabase: WithDatabase = (run) => run(db)
  function post(
    overrides: Partial<SandboxMessage>,
    drain = (id: string) => drainTestTenant(db, id),
    enqueueConnection = withDatabase,
  ) {
    const request = new Request('https://example.org/api/sandbox', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tenant_id,
        automation_id: automationId,
        revision: 1,
        session_id,
        event_id: crypto.randomUUID(),
        username: 'mia',
        type: 'dm.received',
        step_index: 0,
        text: 'pricing',
        ...overrides,
      }),
    })
    return api.fetch(request, {
      settings: {},
      consoleAllowed: true,
      withConsole: withDatabase,
      withDatabase: enqueueConnection,
      drain,
      wake() {
        throw new Error('Unexpected live delivery')
      },
    })
  }
  const openingId = crypto.randomUUID()
  const opening = await post({ event_id: openingId })
  const state = await opening.json()
  if (opening.status !== 200 || state.index !== 2 || state.test.status !== 'waiting')
    throw new Error('Failed to open sandbox conversation')
  const [conversation] = await conversations(db, sandboxTenant)
  const history = () => testHistory(db, tenant_id, session_id)
  async function expireQueuedReply() {
    // Hold the message after enqueue so its deadline passes before a worker reads it.
    await post(reply, async () => new Response(null, { status: 202 }))
    if ((await pendingJobs(db, sandboxTenant)) !== 1) throw new Error('Expected one queued reply')
    await expireConversations(db, sandboxTenant)
  }
  return {
    db,
    post,
    history,
    conversation,
    openingId,
    expireQueuedReply,
    tenant_id,
    session_id,
    automationId,
    save,
    draft_config,
  }
}
