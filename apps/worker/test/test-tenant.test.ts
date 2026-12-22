import { guideFlow, keywordAutomation, publicAndPrivateReply, publicReply } from '@bloatato/testing/pricing'
import { random } from '@bloatato/testing/random'
import { describe, expect, test } from 'vitest'
import { TestEnv } from './test-tenant.test-env.ts'

describe('Inbox processing without an automation', () => {
  test('ROB-39 a bounded wakeup leaves the remaining messages durable for the next invocation', async () => {
    const env = new TestEnv()
    await env.setupPrimaryProfile({ mode: 'test' })
    await env.setupBacklog({ messages: 13 })

    await env.processBatch()
    await env.processBatch()

    expect(env.getBatchInteractions({ batch: 1 })).toHaveLength(12)
    expect(env.getJobsAfterBatch({ batch: 1 })).toBe(1)
    expect(env.getDistinctEvents({ batch: 2 })).toBe(13)
    expect(env.getJobsAfterBatch({ batch: 2 })).toBe(0)
  })

  test('ROB-07 a malformed inbox message cannot starve a healthy profile', async () => {
    const env = new TestEnv()
    await env.setupPrimaryProfile({ mode: 'live' })

    const eventId = random.eventId()
    const healthy = random.id()
    await env.setupProfile({ tenantId: healthy })
    const text = random.text()
    await env.enqueueDm({ tenantId: env.getTenantId(), accountId: env.getAccountId(), text, occurredAt: 0 })
    await env.enqueueDm({ eventId, text, tenantId: healthy, accountId: healthy })
    await env.runJobs()
    expect(await env.getInteractions({ tenantId: healthy })).toMatchObject([{ event_id: eventId }])
    expect(await env.getPendingJobs({ tenantId: healthy })).toBe(0)
    expect(await env.getInteractions({ tenantId: env.getTenantId() })).toEqual([])
    expect(await env.getPendingJobs({ tenantId: env.getTenantId() })).toBe(0)
  })
})

describe('comment → public reply', () => {
  const { steps, stepNames } = publicReply
  test('DEL-19 without Instagram credentials the jobs worker never calls Meta and keeps live deliveries queued', async () => {
    const env = new TestEnv()
    await env.setupAutomation({ automation: keywordAutomation({ steps }), mode: 'live' })
    expect(await env.getStepIndex()).toBeUndefined()
    const run = await env.receiveComment()
    expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
    await env.claimDelivery({ id: run.id, step: stepNames.replyToComment })
    await env.ageAttempt()
    await env.enqueueComment({ tenantId: env.getTenantId(), accountId: env.getAccountId(), newContact: true })

    await env.runJobs({ scheduled: true })
    await env.runJobs({ settings: { INSTAGRAM_TOKENS: '', INSTAGRAM_HISTORY_TOKENS: '' } })

    expect(env.getMetaCalls()).toBe(0)
    expect(await env.getAcceptedActions()).toHaveLength(0)
    expect(await env.getPendingJobs({ tenantId: env.getTenantId() })).toBeGreaterThan(0)
  })
})

describe('comment → public reply → private DM', () => {
  const { steps, stepNames } = publicAndPrivateReply
  test('DEL-18 scheduled recovery never sends to Meta or looks up delivery history for a test tenant with credentials', async () => {
    const env = new TestEnv()
    await env.setupAutomation({ automation: keywordAutomation({ steps }), mode: 'test' })
    expect(await env.getStepIndex()).toBeUndefined()
    const run = await env.receiveComment()
    expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
    await env.claimDelivery({ id: run.id, step: stepNames.replyToComment })
    await env.ageAttempt()
    await env.enqueueComment({ tenantId: env.getTenantId(), accountId: env.getAccountId(), newContact: true })

    await env.runJobs({
      scheduled: true,
      settings: { INSTAGRAM_TOKENS: JSON.stringify({ [env.getAccountId()]: 'token' }) },
    })

    expect(env.getMetaCalls()).toBe(0)
    expect(await env.getAcceptedActions()).toHaveLength(2)
  })

  test('ROB-34 restoring credentials drains a leased job exactly once', async () => {
    const env = new TestEnv()
    await env.setupAutomation({ automation: keywordAutomation({ steps }), mode: 'live' })

    env.setupReceipts({ reply: 'reply', prompt: 'prompt' })
    expect(await env.getStepIndex()).toBeUndefined()
    await env.receiveComment()
    expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
    await env.runJobs()
    expect(env.getMetaCalls()).toBe(0)
    await env.releaseOutbox()
    expect(env.getVisibleJobs()).toBe(1)
    const settings = { INSTAGRAM_TOKENS: JSON.stringify({ [env.getAccountId()]: 'token' }) }
    await env.runJobs({ settings })
    await env.runJobs({ settings })
    expect(env.getMetaCalls()).toBe(2)
    expect(await env.getStepIndex()).toBe(stepNames.completed)
    expect(await env.getConversations()).toMatchObject([{ status: 'completed' }])
    expect(await env.getActions()).toMatchObject([
      { attempts: 1, result_id: 'reply' },
      { attempts: 1, result_id: 'prompt' },
    ])
    expect(await env.getPendingJobs({ tenantId: env.getTenantId() })).toBe(0)
  })

  test('ROB-35 credential rotation never routes the next action through another account', async () => {
    const env = new TestEnv()
    await env.setupAutomation({ automation: keywordAutomation({ steps }), mode: 'live' })

    env.setupReceipts({ reply: 'reply', prompt: 'prompt' })
    expect(await env.getStepIndex()).toBeUndefined()
    await env.receiveComment()
    expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
    await env.processOutbox({ accountId: env.getAccountId(), token: 'old' })
    expect(await env.getStepIndex()).toBe(stepNames.askForEmailDm)
    const other = random.accountId()
    await env.processOutbox({ accountId: other, token: 'other' })
    expect(env.getMetaCalls()).toBe(1)
    await env.releaseOutbox()
    expect(env.getVisibleJobs()).toBe(1)
    await env.runJobs({
      settings: { INSTAGRAM_TOKENS: JSON.stringify({ [env.getAccountId()]: 'new', [other]: 'other' }) },
    })
    expect(await env.getStepIndex()).toBe(stepNames.completed)
    expect(env.getAuthorization()).toEqual(['Bearer old', 'Bearer new'])
    expect(env.getPath()).toBe(`/v27.0/${env.getAccountId()}/messages`)
    expect(await env.getConversations()).toMatchObject([{ status: 'completed' }])
  })
})

describe('comment → public reply → request email → send guide', () => {
  const { steps, stepNames } = guideFlow
  test('DEL-17 the smoke endpoint drains one test profile through follow-ups and preserves other profiles and delayed jobs', async () => {
    const env = new TestEnv()
    await env.setupAutomation({ automation: keywordAutomation({ steps }), mode: 'test' })

    env.setupDrain()
    const live = await env.createTenant({ test: true })
    expect(await env.getTestFlag({ tenantId: live })).toBe(false)
    await env.updateTenant({ test: false })
    expect(await env.getTestFlag({ tenantId: env.getTenantId() })).toBe(true)
    await env.linkProfile({ accountId: random.accountId() })
    expect(env.getLinkError()).toBeInstanceOf(Error)
    await env.enqueueComment({ tenantId: live, accountId: random.accountId() })
    await env.drain({ tenantId: `${random.id()}.` })
    expect(env.getDrainStatus()).toBe(400)
    for (const tenantId of [live, random.id()]) {
      await env.drain({ tenantId })
      expect(env.getDrainStatus()).toBe(404)
    }
    expect(await env.getStepIndex()).toBeUndefined()
    await env.enqueueComment({ tenantId: env.getTenantId(), accountId: env.getAccountId(), copies: 15 })
    await env.drain({ tenantId: env.getTenantId() })
    expect(env.getDrainStatus()).toBe(200)
    expect(await env.getDrainBody()).toEqual({ tenant_id: env.getTenantId(), pending: 0 })
    expect(await env.getConversations()).toMatchObject([{ status: 'waiting', step_index: stepNames.waitForEmailDm }])
    await env.enqueueDm({ tenantId: env.getTenantId(), accountId: env.getAccountId(), text: random.email() })
    await env.drain({ tenantId: env.getTenantId() })
    expect(env.getDrainStatus()).toBe(200)
    expect(await env.getConversations()).toMatchObject([{ status: 'completed', step_index: stepNames.completed }])
    expect(await env.getActions()).toMatchObject(
      Array(3).fill({ status: 'accepted', result_id: expect.stringMatching(/^test:/) }),
    )
    expect(await env.getPendingJobs({ tenantId: live })).toBe(1)
    await env.enqueueComment({ tenantId: env.getTenantId(), accountId: env.getAccountId(), delay: 60 })
    await env.drain({ tenantId: env.getTenantId() })
    expect(env.getDrainStatus()).toBe(202)
    expect(await env.getDrainBody()).toEqual({ tenant_id: env.getTenantId(), pending: 1 })
  })
})
