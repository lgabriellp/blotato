import { defineSteps, dm, pricingEvents, trigger } from '@bloatato/testing/pricing'
import { random } from '@bloatato/testing/random'
import { expect, test } from 'vitest'
import { TestEnv } from './enqueue.test-env.ts'

test.each([0, 1, 50])(
  'enqueue %i live events in order with one query, skipping test and unlinked accounts',
  async (size) => {
    const env = new TestEnv()
    const tenantId = random.id()
    const accountId = random.accountId()
    const testAccount = random.accountId()
    await env.setupProfile({ tenantId, accountId })
    await env.setupProfile({ tenantId: random.id(), accountId: testAccount, test: true })
    const contactId = random.contactId()
    const comment = (accountId: string) => ({
      type: 'comment.received' as const,
      eventId: random.eventId(),
      accountId,
      contactId,
      mediaId: random.id(),
      text: random.text(),
      occurredAt: null,
    })
    const events = Array.from({ length: size }, () => comment(accountId))
    await env.enqueueBatch({ events: [comment(testAccount), ...events, comment(random.accountId())] })
    expect(env.getAccepted()).toBe(size)
    expect(env.getQueryCount()).toBe(1)
    await env.readInbox({ tenantId, count: size })
    expect(env.getMessages()).toEqual(events.map((event) => ({ tenant_id: tenantId, event })))
  },
)

test('the API role preserves active conversation ownership for the same contact across two tenants', async () => {
  const env = new TestEnv()
  const { event, message: incoming } = pricingEvents()
  const message = { ...incoming }
  const otherMessage = { ...message, accountId: random.accountId() }
  const tenantId = random.id()
  const other = random.id()
  const { steps, stepNames } = defineSteps({ receiveComment: trigger, sendDm: dm })
  await env.setupRoles()
  await env.setupProfile({ tenantId, accountId: event.accountId })
  await env.setupProfile({ tenantId: other, accountId: otherMessage.accountId })
  await env.setupAutomation({ tenantId, steps, approval: { input: event.text, replies: [] } })
  const conversation = await env.receiveComment({ comment: event })
  expect(env.getReceived()).toMatchObject([{ step_index: stepNames.sendDm }])

  await env.useRole({ role: 'api' })
  await env.enqueueBatch({ events: [message, otherMessage] })
  expect(env.getAccepted()).toBe(2)
  await env.useRole({ role: 'worker' })
  await env.readInbox({ tenantId })
  await env.readInbox({ tenantId: other })
  expect(env.getMessages()).toEqual([
    { tenant_id: tenantId, event: message, active_conversation_id: conversation.id },
    { tenant_id: other, event: otherMessage },
  ])
})
