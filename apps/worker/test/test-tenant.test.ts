import { commit, readConsole } from '@bloatato/database'
import { actions, conversations, interactions, makeVisible, seedProfile, setAttempt } from '@bloatato/database/fixtures'
import { openConsole } from '@bloatato/database/local'
import { connect } from '@bloatato/database/postgres'
import { pendingJobs, publish } from '@bloatato/database/queue'
import { claimAction, linkInstagramAccount, receiveEvent } from '@bloatato/database/runtime'
import { instagramGraph } from '@bloatato/instagram'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import worker from '../src/edge.ts'
import { processOutbox, runJobs } from '../src/jobs.ts'

vi.mock('@bloatato/database/postgres', () => ({ connect: vi.fn() }))

afterEach(() => vi.restoreAllMocks())

test('DEL-17 the smoke endpoint drains one test profile through follow-ups and preserves other profiles and delayed jobs', async () => {
  const env = new TestEnv()

  await env.setupProfile({ mode: 'test' })

  await env.drainProfile({ copies: 15 })

  expect(env.getLiveFlag()).toBe(false)
  expect(env.getTestFlag()).toBe(true)
  expect(env.getLinkError()).toBeInstanceOf(Error)
  expect(env.getInvalidStatus()).toBe(400)
  expect(env.getLiveStatus()).toBe(404)
  expect(env.getMissingStatus()).toBe(404)
  expect(env.getFirstStatus()).toBe(200)
  expect(env.getFirstDrain()).toEqual({ tenant_id: env.getTenantId(), pending: 0 })
  expect(env.getAfterFirstDrain()).toMatchObject([{ status: 'waiting' }])
  expect(env.getReplyStatus()).toBe(200)
  expect(env.getAfterReply()).toMatchObject([{ status: 'completed' }])
  expect(env.getReceipts()).toHaveLength(3)
  expect(env.getAccepted()).toBe(true)
  expect(env.getLiveJobs()).toBe(1)
  expect(env.getDelayedStatus()).toBe(202)
  expect(env.getDelayedDrain()).toEqual({ tenant_id: env.getTenantId(), pending: 1 })
})

test('DEL-18 scheduled recovery never sends to Meta or looks up delivery history for a test tenant with credentials', async () => {
  const env = new TestEnv()

  await env.setupProfile({ mode: 'test' })
  await env.setupInterruptedSend()

  await env.recover({ credentials: true })

  expect(env.getMetaCalls()).toBe(0)
  expect(await env.getAcceptedActions()).toHaveLength(2)
})

test('DEL-19 without Instagram credentials the jobs worker never calls Meta and keeps live deliveries queued', async () => {
  const env = new TestEnv()

  await env.setupProfile({ mode: 'live' })
  await env.setupInterruptedSend()

  await env.recover({ credentials: false })

  expect(env.getMetaCalls()).toBe(0)
  expect(await env.getAcceptedActions()).toHaveLength(0)
  expect(await env.getPendingJobs()).toBeGreaterThan(0)
})

test('ROB-07 a malformed inbox message cannot starve a healthy profile', async () => {
  const env = new TestEnv()

  await env.setupProfile({ mode: 'live' })

  await env.processMalformedEvent()

  expect(env.getHealthyInteractions()).toMatchObject([{ event_id: 'valid' }])
  expect(env.getHealthyJobs()).toBe(0)
  expect(env.getMalformedInteractions()).toEqual([])
})

test('ROB-34 restoring credentials drains a leased job exactly once', async () => {
  const env = new TestEnv()

  await env.setupProfile({ mode: 'live' })

  await env.restoreCredentials()

  expect(env.getUnauthorizedCalls()).toBe(0)
  expect(env.getVisibleJobs()).toBe(1)
  expect(env.getSends()).toBe(2)
  expect(await env.getConversations()).toMatchObject([{ status: 'waiting' }])
  expect(await env.getActions()).toMatchObject([
    { attempts: 1, result_id: 'reply' },
    { attempts: 1, result_id: 'prompt' },
  ])
  expect(await env.getPendingJobs()).toBe(0)
})

test('ROB-35 credential rotation never routes the next action through another account', async () => {
  const env = new TestEnv()

  await env.setupProfile({ mode: 'live' })

  await env.rotateCredentials()

  expect(env.getFirstCalls()).toBe(1)
  expect(env.getJobsAfterRotation()).toBe(1)
  expect(env.getAuthorization()).toEqual(['Bearer old', 'Bearer new'])
  expect(env.getPath()).toBe(`/v27.0/${env.getAccountId()}/messages`)
  expect(await env.getConversations()).toMatchObject([{ status: 'waiting' }])
})

test('ROB-39 a bounded wakeup leaves the remaining messages durable for the next invocation', async () => {
  const env = new TestEnv()

  await env.setupProfile({ mode: 'test' })
  await env.setupBacklog({ messages: 13 })

  await env.processBatch()
  await env.processBatch()

  expect(env.getBatchInteractions({ batch: 1 })).toHaveLength(12)
  expect(env.getJobsAfterBatch({ batch: 1 })).toBe(1)
  expect(env.getDistinctEvents({ batch: 2 })).toBe(13)
  expect(env.getJobsAfterBatch({ batch: 2 })).toBe(0)
})

type Profile = Awaited<ReturnType<typeof createProfile>>
class TestEnv {
  private profile!: Profile
  private readonly request = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected Meta call'))
  private readonly batches: { events: Awaited<ReturnType<typeof interactions>>; pending: number }[] = []
  async setupProfile({ mode }: { mode: 'live' | 'test' }) {
    this.profile = await createProfile(mode === 'test')
  }
  async setupInterruptedSend() {
    const { db, tenant_id, comment } = this.profile
    const [run] = await receiveEvent(db, comment)
    await claimAction(db, { tenant_id, conversation_id: run.id, step_index: run.step_index })
    await setAttempt(db, tenant_id, new Date(0))
    await publish(db, 'inbox', { tenant_id, event: { ...comment, eventId: 'second', contactId: 'leo' } })
  }
  async setupBacklog({ messages }: { messages: number }) {
    const { db, tenant_id, comment } = this.profile
    for (let i = 0; i < messages; i++)
      await publish(db, 'inbox', { tenant_id, event: { ...comment, eventId: String(i), text: 'unmatched' } })
  }
  async processBatch() {
    const { db, tenant_id } = this.profile
    await runJobs(db, {}, false)
    this.batches.push({ events: await interactions(db, tenant_id), pending: await pendingJobs(db, tenant_id) })
  }
  getBatchInteractions({ batch }: { batch: number }) {
    return this.batches[batch - 1].events
  }
  getJobsAfterBatch({ batch }: { batch: number }) {
    return this.batches[batch - 1].pending
  }
  getDistinctEvents({ batch }: { batch: number }) {
    return new Set(this.getBatchInteractions({ batch }).map((row) => row.event_id)).size
  }
  async recover({ credentials }: { credentials: boolean }) {
    const { db, accountId } = this.profile
    if (credentials)
      return runJobs(db, { INSTAGRAM_TOKENS: JSON.stringify({ [accountId]: 'token' }) }, true, this.request)
    await runJobs(db, {}, true, this.request)
    await runJobs(db, { INSTAGRAM_TOKENS: '', INSTAGRAM_HISTORY_TOKENS: '' }, false, this.request)
  }
  getMetaCalls() {
    return this.request.mock.calls.length
  }
  async getAcceptedActions() {
    return (await this.getActions()).filter((action) => action.status === 'accepted')
  }
  getActions() {
    return actions(this.profile.db, this.profile.tenant_id)
  }
  getConversations() {
    return conversations(this.profile.db, this.profile.tenant_id)
  }
  getPendingJobs() {
    return pendingJobs(this.profile.db, this.profile.tenant_id)
  }

  private drainProfileResult!: Awaited<ReturnType<typeof drainProfile>>
  async drainProfile({ copies }: { copies: number }) {
    this.drainProfileResult = await drainProfile(this.profile, copies)
  }
  getTenantId = () => this.drainProfileResult.tenantId
  getLiveFlag = () => this.drainProfileResult.liveFlag
  getTestFlag = () => this.drainProfileResult.testFlag
  getLinkError = () => this.drainProfileResult.linkError
  getInvalidStatus = () => this.drainProfileResult.invalidStatus
  getLiveStatus = () => this.drainProfileResult.liveStatus
  getMissingStatus = () => this.drainProfileResult.missingStatus
  getFirstStatus = () => this.drainProfileResult.firstStatus
  getFirstDrain = () => this.drainProfileResult.firstDrain
  getAfterFirstDrain = () => this.drainProfileResult.afterFirstDrain
  getReplyStatus = () => this.drainProfileResult.replyStatus
  getAfterReply = () => this.drainProfileResult.afterReply
  getReceipts = () => this.drainProfileResult.receipts
  getAccepted = () => this.drainProfileResult.accepted
  getLiveJobs = () => this.drainProfileResult.liveJobs
  getDelayedStatus = () => this.drainProfileResult.delayedStatus
  getDelayedDrain = () => this.drainProfileResult.delayedDrain

  private processMalformedEventResult!: Awaited<ReturnType<typeof processMalformedEvent>>
  async processMalformedEvent() {
    this.processMalformedEventResult = await processMalformedEvent(this.profile)
  }
  getHealthyInteractions = () => this.processMalformedEventResult.healthyInteractions
  getHealthyJobs = () => this.processMalformedEventResult.healthyJobs
  getMalformedInteractions = () => this.processMalformedEventResult.malformedInteractions

  private restoreCredentialsResult!: Awaited<ReturnType<typeof restoreCredentials>>
  async restoreCredentials() {
    this.restoreCredentialsResult = await restoreCredentials(this.profile)
  }
  getUnauthorizedCalls = () => this.restoreCredentialsResult.unauthorizedCalls
  getVisibleJobs = () => this.restoreCredentialsResult.visibleJobs
  getSends = () => this.restoreCredentialsResult.sends

  private rotateCredentialsResult!: Awaited<ReturnType<typeof rotateCredentials>>
  async rotateCredentials() {
    this.rotateCredentialsResult = await rotateCredentials(this.profile)
  }
  getAccountId = () => this.rotateCredentialsResult.accountId
  getFirstCalls = () => this.rotateCredentialsResult.firstCalls
  getJobsAfterRotation = () => this.rotateCredentialsResult.visibleJobs
  getAuthorization = () => this.rotateCredentialsResult.authorization
  getPath = () => this.rotateCredentialsResult.path
}

async function createProfile(test: boolean) {
  const db = await openConsole()
  onTestFinished(db.destroy.bind(db))
  const tenant_id = crypto.randomUUID()
  const accountId = `test:${tenant_id}`
  await seedProfile(db, tenant_id, accountId, test)
  const { automationId } = await commit(db, {
    type: 'automation',
    tenant_id,
    draft_config: {
      name: 'Pricing',
      cover: 0,
      steps: [
        { kind: 'trigger', type: 'comment.received', keyword: 'pricing' },
        { kind: 'action', type: 'comment.send', text: 'Sent you a DM!' },
        { kind: 'action', type: 'dm.send', text: "What's your email?" },
        { kind: 'trigger', type: 'dm.received', containsEmail: true },
        { kind: 'action', type: 'dm.send', text: 'https://example.org/pricing' },
      ],
    },
  })
  const key = { tenant_id, id: automationId, revision: 1 }
  await commit(db, { ...key, type: 'approve', runs: [{ input: 'pricing', replies: ['mia@example.org'] }] })
  await commit(db, { ...key, type: 'toggle', enabled: true })
  const comment = {
    accountId,
    contactId: 'mia',
    type: 'comment.received' as const,
    mediaId: 'post',
    eventId: 'comment',
    text: 'pricing',
    occurredAt: Date.now(),
  }
  return { db, tenant_id, accountId, comment }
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

async function drainProfile(profile: Profile, copies: number) {
  const { db, tenant_id, comment, accountId } = profile
  vi.spyOn(db, 'destroy').mockResolvedValue()
  vi.mocked(connect).mockReturnValue(db)
  const drain = (id: string) =>
    worker.fetch(new Request(`https://internal/test-tenants/${id}/drain`, { method: 'POST' }), { DATABASE_URL: 'test' })

  const live = await commit(db, { type: 'tenant', name: 'Live', handle: 'live', test: true })
  const liveFlag = live.tenants.find((t) => t.tenant_id === live.tenant_id)?.test
  await commit(db, { type: 'tenant', tenant_id, name: 'Smoke', handle: 'smoke', test: false })
  const testFlag = (await readConsole(db)).tenants.find((t) => t.tenant_id === tenant_id)?.test
  const linkError = await rejection(linkInstagramAccount(db, tenant_id, '12345'))
  await publish(db, 'inbox', { tenant_id: live.tenant_id, event: { ...comment, accountId: 'live' } })
  const invalidStatus = (await drain('invalid')).status
  const liveStatus = (await drain(live.tenant_id)).status
  const missingStatus = (await drain(crypto.randomUUID())).status
  for (let i = 0; i < copies; i++) await publish(db, 'inbox', { tenant_id, event: comment })
  const response = await drain(tenant_id)
  const firstStatus = response.status
  const firstDrain = await response.json()
  const run = () => conversations(db, tenant_id)
  const afterFirstDrain = await run()
  await publish(db, 'inbox', {
    tenant_id,
    event: {
      type: 'dm.received',
      accountId,
      contactId: 'mia',
      eventId: 'answer',
      text: 'mia@example.org',
      occurredAt: Date.now(),
    },
  })
  const replyStatus = (await drain(tenant_id)).status
  const afterReply = await run()
  const receipts = await actions(db, tenant_id)

  const observedAccepted = receipts.every((a) => a.status === 'accepted' && a.result_id?.startsWith('test:'))
  const liveJobs = await pendingJobs(db, live.tenant_id)
  await publish(db, 'inbox', { tenant_id, event: comment }, 60)
  const delayed = await drain(tenant_id)
  const delayedStatus = delayed.status
  const delayedDrain = await delayed.json()

  return {
    tenantId: tenant_id,
    liveFlag,
    testFlag,
    linkError,
    invalidStatus,
    liveStatus,
    missingStatus,
    firstStatus,
    firstDrain,
    afterFirstDrain,
    replyStatus,
    afterReply,
    receipts,
    accepted: observedAccepted,
    liveJobs,
    delayedStatus,
    delayedDrain,
  }
}

async function processMalformedEvent(profile: Profile) {
  const { db, tenant_id, accountId } = profile

  const healthy = crypto.randomUUID()
  await seedProfile(db, healthy, 'healthy', false)
  const event = {
    type: 'dm.received' as const,
    contactId: 'leo',
    eventId: 'invalid',
    accountId,
    text: 'hi',
    occurredAt: 0,
  }
  await publish(db, 'inbox', { tenant_id, event })
  await publish(db, 'inbox', {
    tenant_id: healthy,
    event: { ...event, accountId: 'healthy', eventId: 'valid', occurredAt: Date.now() },
  })
  // Even after a failed invocation, the next worker must reach the healthy message.
  for (let attempt = 0; attempt < 2; attempt++) await Promise.allSettled([runJobs(db, {}, false)])
  const healthyInteractions = await interactions(db, healthy)
  const healthyJobs = await pendingJobs(db, healthy)
  const malformedInteractions = await interactions(db, tenant_id)

  return { healthyInteractions, healthyJobs, malformedInteractions }
}

async function restoreCredentials(profile: Profile) {
  const { db, tenant_id, accountId, comment } = profile

  await receiveEvent(db, comment)
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ id: 'reply' }))
    .mockResolvedValueOnce(Response.json({ message_id: 'prompt', recipient_id: 'mia' }))
  await runJobs(db, {}, false, request)
  const unauthorizedCalls = request.mock.calls.length
  const visibleJobs = await makeVisible(db, tenant_id, 'outbox')
  const env = { INSTAGRAM_TOKENS: JSON.stringify({ [accountId]: 'token' }) }
  await runJobs(db, env, false, request)
  await runJobs(db, env, false, request)
  const sends = request.mock.calls.length

  return {
    unauthorizedCalls,
    visibleJobs,
    sends,
  }
}

async function rotateCredentials(profile: Profile) {
  const { db, tenant_id, accountId, comment } = profile

  await receiveEvent(db, comment)
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ id: 'reply' }))
    .mockResolvedValueOnce(Response.json({ message_id: 'prompt', recipient_id: 'mia' }))
  await processOutbox(db, () => instagramGraph(accountId, 'old', request))
  await processOutbox(db, () => instagramGraph('different', 'other', request))
  const firstCalls = request.mock.calls.length
  const visibleJobs = await makeVisible(db, tenant_id, 'outbox')
  await runJobs(db, { INSTAGRAM_TOKENS: JSON.stringify({ [accountId]: 'new', different: 'other' }) }, false, request)
  const calls = request.mock.calls.map((args) => new Request(...args))
  const observedAuthorization = calls.map((req) => req.headers.get('authorization'))
  const path = decodeURIComponent(new URL(calls[1].url).pathname)

  return {
    accountId,
    firstCalls,
    visibleJobs,
    authorization: observedAuthorization,
    path,
  }
}
