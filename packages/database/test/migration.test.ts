import { emailRequest, pricingEvents, privateReply } from '@bloatato/testing/pricing'
import { random } from '@bloatato/testing/random'
import { expect, test } from 'vitest'
import { sandboxTenant } from '../src/sandbox.ts'
import { TestEnv } from './migration.test-env.ts'

test('a failed admin migration rolls back before a retry and preserves existing profiles', async () => {
  const env = new TestEnv()

  env.setupDatabase()
  await env.migrateWithFailure({ statement: 'create table dead_letters' })

  expect(env.getMigrationError()).toMatchObject({ message: expect.stringContaining('division by zero') })
  expect(await env.getTables()).toEqual([{ tenants: null, queues: null }])
  await env.migrate()
  const tenantId = random.id()
  await env.insertProfile({ tenantId, handle: random.username() })
  await env.migrate()
  expect(await env.getProfiles()).toEqual([
    { tenant_id: tenantId, test: false },
    { tenant_id: sandboxTenant, test: true },
    { tenant_id: '9dc68b8c-44e6-4a47-84c1-4fac02345e3a', test: true },
  ])
})

test('upgrading a deployed database twice preserves profiles and delayed webhook messages', async () => {
  const env = new TestEnv()
  await env.setupDeployedDatabase()
  const tenantId = random.id()
  await env.insertProfile({ tenantId, handle: random.username() })
  await env.enqueue({ queue: 'inbox', message: { tenant_id: tenantId, event: pricingEvents().event }, delay: 60 })
  const jobs = await env.getJobs({ queue: 'inbox' })

  await env.migrate({ runtimeRoles: true })
  await env.migrate({ runtimeRoles: true })

  expect(await env.getProfiles()).toContainEqual({ tenant_id: tenantId, test: false })
  expect(await env.getJobs({ queue: 'inbox' })).toEqual(jobs)
})

test('the conversation upgrade preserves independent draft and active limits and prior denials', async () => {
  const env = new TestEnv()
  await env.setupPreviousSchema()
  const tenantId = random.id()
  const { event } = pricingEvents()
  const automationId = await env.setupAutomation({
    tenantId,
    accountId: event.accountId,
    steps: privateReply.steps,
    draftLimit: null,
    activeLimit: 2,
  })
  await env.insertInteraction({ tenantId, event, deniedReason: 'start_limit' })

  await env.migrate()

  expect(await env.getAutomation({ automationId })).toMatchObject({
    revision: 2,
    active_revision: 1,
    draft_config: { maxConversationsPerPerson: null },
    active_config: { maxConversationsPerPerson: 2 },
  })
  expect(await env.getInteraction({ event })).toMatchObject({ outcome: 'denied', denied_reason: 'conversation_limit' })
})

test('a failed upgrade rolls back pending retries and preserves their delivery schedule on retry', async () => {
  const env = new TestEnv()
  await env.setupPreviousSchema()
  const { steps, stepNames } = privateReply
  const tenantId = random.id()
  const { event, message: incoming } = pricingEvents()
  const message = { ...incoming }
  const automationId = await env.setupAutomation({
    tenantId,
    accountId: event.accountId,
    steps,
    draftLimit: 1,
    activeLimit: 1,
  })
  const conversationId = await env.insertConversation({
    tenantId,
    automationId,
    event,
    step: stepNames.sendDm,
    status: 'running',
  })
  const job = { tenant_id: tenantId, execution_id: conversationId, step_index: stepNames.sendDm }
  await env.insertAction({ job, status: 'pending', attempts: 1 })
  await env.enqueue({ queue: 'outbox', message: { ...job, attempts: 1 }, delay: 60 })
  await env.enqueue({ queue: 'inbox', message: { tenant_id: tenantId, event: message, active_id: conversationId } })
  const before = await env.getJobs({ queue: 'outbox' })

  await env.migrateWithFailure({ statement: 'create table if not exists sandbox_sessions' })
  expect(env.getMigrationError()).toMatchObject({ message: expect.stringContaining('division by zero') })
  expect(await env.getJobs({ queue: 'outbox' })).toEqual(before)
  await env.migrate()

  expect(await env.getJobs({ queue: 'outbox' })).toEqual([
    {
      ...before[0],
      message: {
        tenant_id: tenantId,
        conversation_id: conversationId,
        step_index: stepNames.sendDm,
        attempts: 1,
      },
    },
  ])
  expect(await env.getJobs({ queue: 'inbox' })).toMatchObject([
    { message: { active_conversation_id: conversationId, event: message } },
  ])
  expect(await env.getInteraction({ event })).toMatchObject({
    conversation_id: conversationId,
    outcome: 'matched',
    step_index: stepNames.receiveComment,
  })
})

test('a failed delivery retains its dead letter after the conversation upgrade', async () => {
  const env = new TestEnv()
  await env.setupPreviousSchema()
  const tenantId = random.id()
  const { event } = pricingEvents()
  const { steps, stepNames } = privateReply
  const automationId = await env.setupAutomation({
    tenantId,
    accountId: event.accountId,
    steps,
    draftLimit: null,
    activeLimit: null,
  })
  const conversationId = await env.insertConversation({
    tenantId,
    automationId,
    event,
    step: stepNames.sendDm,
    status: 'failed',
  })
  const job = { tenant_id: tenantId, execution_id: conversationId, step_index: stepNames.sendDm }
  await env.insertAction({ job, status: 'failed', attempts: 4 })
  await env.insertDeadLetter({ job, attempts: 4 })

  await env.migrate()

  expect(await env.getDeadLetters({ tenantId })).toMatchObject([
    { conversation_id: conversationId, step_index: stepNames.sendDm, attempts: 4 },
  ])
})

test('a deferred email DM resumes its original conversation without resending the accepted prompt', async () => {
  const env = new TestEnv()
  await env.setupPreviousSchema()
  const tenantId = random.id()
  const { event, message } = pricingEvents()
  const { steps, stepNames } = emailRequest
  const automationId = await env.setupAutomation({
    tenantId,
    accountId: event.accountId,
    steps,
    draftLimit: null,
    activeLimit: null,
  })
  const conversationId = await env.insertConversation({
    tenantId,
    automationId,
    event,
    step: stepNames.waitForEmailDm,
    status: 'waiting',
  })
  const prompt = { execution_id: conversationId, step_index: stepNames.askForEmailDm }
  const receipt = random.id()
  await env.insertAction({ job: { ...prompt, tenant_id: tenantId }, status: 'accepted', attempts: 1, receipt })
  await env.insertInteraction({ tenantId, event: message })
  await env.enqueue({
    queue: 'inbox',
    message: { tenant_id: tenantId, event: { ...message, replyTo: receipt }, prompt },
  })

  await env.migrate()
  await env.processQueuedDm()

  expect(await env.getActions({ tenantId })).toMatchObject([
    {
      conversation_id: conversationId,
      step_index: stepNames.askForEmailDm,
      status: 'accepted',
      result_id: receipt,
      attempts: 1,
    },
    { conversation_id: conversationId, step_index: stepNames.sendLinkDm, status: 'pending', attempts: 0 },
  ])
})
