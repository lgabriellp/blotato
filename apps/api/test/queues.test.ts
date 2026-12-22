import {
  dm,
  guide,
  guideAutomation,
  guideFlow,
  incoming,
  question,
  publicText as reply,
} from '@bloatato/testing/pricing'
import { random } from '@bloatato/testing/random'
import { describe, expect, test } from 'vitest'
import { throughEmailDm, throughPrompt, throughPublicReply } from './guide-interactions.ts'
import { delivery, post, secrets, TestEnv, url } from './queues.test-env.ts'

describe('API health and Instagram webhooks', () => {
  test.concurrent('health reports a database outage', async () => {
    const env = new TestEnv()
    await env.checkHealth()
    expect(env.getStatus()).toBe(200)
    await env.checkHealth({ offline: true })
    expect(env.getStatus()).toBe(503)
  })

  test.concurrent('Meta challenges and invalid webhooks never open a database connection', async () => {
    const env = new TestEnv()
    const challenge = random.token()
    const request = new Request(
      `${url}?hub.mode=subscribe&hub.verify_token=${secrets.INSTAGRAM_VERIFY_TOKEN}&hub.challenge=${challenge}`,
    )
    await env.requestWebhook({ request })
    expect(await env.getResponseText()).toBe(challenge)
    await env.requestWebhook({ request: new Request(url) })
    expect(env.getStatus()).toBe(403)
    const comment = delivery('comment', random.accountId(), random.eventId(), random.text())
    await env.requestWebhook({ request: post(comment, random.token()) })
    expect(env.getStatus()).toBe(403)
    await env.requestWebhook({ request: post({ object: 'page' }) })
    expect(env.getStatus()).toBe(400)
    expect(env.getDatabaseCalls()).toBe(0)
    expect(env.getWakeCount()).toBe(0)
  })

  test.concurrent('missing either Meta secret disables challenges and linked comment webhooks', async () => {
    const env = new TestEnv()
    const automation = guideAutomation()
    await env.setupAutomation({ automation })
    const challenge = new Request(
      `${url}?hub.mode=subscribe&hub.verify_token=${secrets.INSTAGRAM_VERIFY_TOKEN}&hub.challenge=${random.token()}`,
    )
    for (const settings of [
      {},
      { INSTAGRAM_APP_SECRET: secrets.INSTAGRAM_APP_SECRET },
      { INSTAGRAM_VERIFY_TOKEN: secrets.INSTAGRAM_VERIFY_TOKEN },
    ]) {
      await env.requestWebhook({ request: challenge.clone(), settings })
      expect(env.getStatus()).toBe(404)
      const comment = delivery('comment', env.getWebhookAccountId(), random.eventId(), automation.keyword)
      await env.requestWebhook({ request: post(comment), settings })
      expect(env.getStatus()).toBe(404)
      expect(env.getDatabaseCalls()).toBe(0)
    }
    expect(env.getWakeCount()).toBe(0)
  })

  test.concurrent('a signed comment for an unlinked account is acknowledged without scheduling work', async () => {
    const env = new TestEnv()
    const automation = guideAutomation()
    await env.setupAutomation({ automation })
    const comment = delivery('comment', random.accountId(), random.eventId(), automation.keyword)
    await env.requestWebhook({ request: post(comment) })
    expect(env.getStatus()).toBe(200)
    expect(env.getWakeCount()).toBe(0)
    await env.processInbox()
    expect(env.getProcessed()).toBe(false)
  })

  test.concurrent('ROB-33 a signed batch retains valid events around malformed and unsupported changes', async () => {
    const env = new TestEnv()
    await env.setupAutomation({ automation: guideAutomation() })

    const eventIds = [random.eventId(), random.eventId()]

    const change = (id: string) => ({
      field: 'comments',
      value: { id, from: { id: random.contactId() }, media: { id: random.id() }, text: env.getKeyword() },
    })
    const changes = [
      change(eventIds[0]),
      { field: 'comments', value: { id: random.eventId() } },
      { field: 'likes' },
      change(eventIds[1]),
    ]
    await env.requestWebhook({
      request: post({ object: 'instagram', entry: [{ id: env.getWebhookAccountId(), changes }] }),
    })
    expect(env.getStatus()).toBe(200)
    expect(env.getWakeCount()).toBe(1)
    for (const processed of [true, true, false]) {
      await env.processInbox()
      expect(env.getProcessed()).toBe(processed)
    }
    expect(await env.getInteractionIds()).toEqual([...eventIds].sort())
    expect(await env.getActions()).toHaveLength(2)
  })
})

describe('comment → public reply → request email → send guide', () => {
  const { stepNames } = guideFlow
  describe('Comment and DM delivery', () => {
    test.concurrent('E2E-01 to E2E-04 signed events deliver one ordered guide across redeliveries and a corrected email', async () => {
      const env = new TestEnv()
      const contactId = random.contactId()
      const commentId = random.eventId()
      await env.setupAutomation({ automation: guideAutomation(), contactId, commentId })

      expect(await env.getStepIndex()).toBeUndefined()
      await env.notify({ channel: 'comment', text: random.text() })
      expect(await env.getStepIndex()).toBeUndefined()
      await env.processOutbox()
      expect(env.getProcessed()).toBe(false)
      const comment = { eventId: commentId, text: `Can I get ${env.getKeyword().toUpperCase()} please?` }
      for (let i = 0; i < 2; i++) {
        await env.notify({ channel: 'comment', ...comment })
        expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
      }
      await env.processOutbox({ workers: 2 })
      expect(env.getJobs().filter(Boolean)).toHaveLength(1)
      expect(await env.getStepIndex()).toBe(stepNames.askForEmailDm)
      await env.processOutbox()
      expect(env.getProcessed()).toBe(true)
      expect(await env.getMessages()).toEqual([
        { message: reply },
        { recipient: { comment_id: commentId }, message: { text: question } },
      ])
      expect(await env.getFinalStatus()).toBe('waiting')
      const before = await env.getCurrentConversation()
      expect(await env.getStepIndex()).toBe(stepNames.waitForEmailDm)
      await env.notify({ channel: 'dm', text: random.invalidEmail() })
      expect(await env.getCurrentConversation()).toEqual(before)
      const answer = { eventId: random.eventId(), text: `My email is ${random.email()}` }
      for (let i = 0; i < 2; i++) {
        await env.notify({ channel: 'dm', ...answer })
        expect(await env.getStepIndex()).toBe(stepNames.sendGuideDm)
      }
      await env.processOutbox()
      expect(env.getProcessed()).toBe(true)
      await env.processOutbox()
      expect(env.getProcessed()).toBe(false)
      expect(env.getNotificationStatuses()).toEqual(Array(6).fill(200))
      expect(env.getConsumedNotifications()).toEqual(Array(6).fill(true))
      expect(await env.getMessages()).toHaveLength(3)
      expect(await env.getMessages()).toContainEqual({ recipient: { id: contactId }, message: { text: guide } })
      expect(await env.getStepIndex()).toBe(stepNames.completed)
      expect(await env.getFinalStatus()).toBe('completed')
      expect(env.getNotifications()).toBe(6)
      expect(await env.getPendingJobs()).toBe(0)
    })

    test.concurrent('DEL-01 competing workers consume duplicate notifications and duplicate jobs with one public reply', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      await env.enqueueComments({ count: 2 })
      await env.processInbox({ workers: 2 })
      expect(env.getJobs()).toEqual([true, true])
      expect(await env.getConversations()).toHaveLength(1)
      await env.enqueueDelivery({ step: stepNames.replyToComment })
      await env.processOutbox({ workers: 2 })
      expect(env.getJobs()).toEqual([true, true])
      expect(env.getSendCount()).toBe(1)
      expect(await env.getDeliveries()).toMatchObject([{ body: { message: reply } }])
      expect(await env.getActions()).toMatchObject([
        { status: 'accepted', step_index: stepNames.replyToComment, attempts: 1 },
        { status: 'pending', step_index: stepNames.askForEmailDm, attempts: 0 },
      ])
    })

    test.concurrent('an aborted transition leaves the original inbox message available and rolls back the outbox', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      await env.enqueueComments({ count: 1 })
      expect(await env.getStepIndex()).toBeUndefined()
      await env.interruptTransition()

      expect(env.getInterruption()).toMatchObject({ message: expect.stringContaining('interrupted') })
      expect(env.getStagedJob()).toEqual([expect.anything()])
      await env.readOutbox()
      expect(env.getOutbox()).toBeUndefined()
      expect(await env.getStepIndex()).toBeUndefined()
      await env.processInbox()
      expect(env.getProcessed()).toBe(true)
      expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
      expect(await env.getFinalStatus()).toBe('running')
    })

    test.concurrent('DEL-15 disabling during a send prevents the late receipt from scheduling a prompt', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      expect(await env.getStepIndex()).toBeUndefined()
      await env.receiveComment()
      expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
      await env.processOutbox({
        request: async (...args) => {
          const receipt = await env.acceptDelivery({ args })
          await env.disable()
          return receipt
        },
      })

      expect(await env.getCurrentConversation()).toMatchObject({
        status: 'cancelled',
        step_index: stepNames.replyToComment,
      })
      await env.processOutbox()
      expect(env.getProcessed()).toBe(false)
      expect(await env.getDeliveries()).toMatchObject([{ body: { message: reply } }])
      expect(await env.getActions()).toMatchObject([
        { step_index: stepNames.replyToComment, attempts: 1, result_id: null },
      ])
    })

    test.concurrent('DEL-07 a permanently rejected question closes the run without repeating the public reply', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      expect(await env.getStepIndex()).toBeUndefined()
      const eventId = random.eventId()
      await env.receiveComment({ eventId })
      expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
      await env.processOutbox()
      expect(await env.getStepIndex()).toBe(stepNames.askForEmailDm)
      await env.processOutbox({ request: async () => Response.json({ error: { code: 10 } }, { status: 403 }) })
      expect(env.getSendCount()).toBe(2)
      expect(await env.getCurrentConversation()).toMatchObject({ status: 'failed', expires_at: null })
      expect(await env.getActions()).toMatchObject([
        { status: 'accepted', step_index: stepNames.replyToComment, attempts: 1 },
        { status: 'failed', step_index: stepNames.askForEmailDm, attempts: 1, result_id: null },
      ])
      await env.receiveComment({ eventId })
      expect(env.getReceivedConversations()).toEqual([])
      await env.processOutbox()
      expect(env.getProcessed()).toBe(false)
      expect(await env.getDeliveries()).toMatchObject([{ body: { message: reply } }])
    })

    for (const { name, cancel, status, step_index, sends } of [
      {
        name: 'DEL-14 a DM arriving before the prompt receipt can advance only its original prompt',
        cancel: false,
        status: 'running',
        step_index: stepNames.sendGuideDm,
        sends: 1,
      },
      {
        name: 'DEL-15 a DM arriving before the prompt receipt cannot escape a cancelled run',
        cancel: true,
        status: 'cancelled',
        step_index: stepNames.askForEmailDm,
        sends: 0,
      },
    ]) {
      test.concurrent(name, async () => {
        const env = new TestEnv()
        await env.setupAutomation({ automation: guideAutomation() })

        expect(await env.getStepIndex()).toBeUndefined()
        await env.receiveComment()
        expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
        await env.processOutbox()
        expect(await env.getStepIndex()).toBe(stepNames.askForEmailDm)
        const claim = await env.claimDelivery({ step: stepNames.askForEmailDm })
        const replyTo = random.id()
        await env.receiveDm({ text: random.email(), replyTo })
        expect(env.getProcessed()).toBe(true)
        expect(await env.getStepIndex()).toBe(stepNames.askForEmailDm)
        if (cancel) await env.disable()
        await env.confirmDelivery({ claim, resultId: replyTo })
        await env.releaseInbox()
        await env.processInbox()
        expect(env.getProcessed()).toBe(true)
        expect(await env.getCurrentConversation()).toMatchObject({ status, step_index })
        expect(await env.getInteractions()).toHaveLength(2)
        const before = env.getSendCount()
        await env.processOutbox()
        expect(env.getProcessed()).toBe(true)
        await env.processOutbox()
        expect(env.getProcessed()).toBe(!cancel)
        expect(env.getSendCount()).toBe(before + sends)
      })
    }
  })

  describe('Conversation limits and recipients', () => {
    test.concurrent('LIM-02 a competing comment stays denied when its original conversation ends before dequeue', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      const eventId = random.eventId()
      expect(await env.getStepIndex()).toBeUndefined()
      await env.receiveComment()
      expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
      await env.postComment({ eventId, text: env.getKeyword() })
      expect(env.getNotificationStatuses()).toEqual([200])
      await env.processOutbox({ request: async () => Response.json({ error: { code: 10 } }, { status: 400 }) })
      expect(await env.getFinalStatus()).toBe('failed')
      await env.processInbox()
      expect(env.getProcessed()).toBe(true)
      await env.readOutbox()
      expect(env.getOutbox()).toBeUndefined()
      expect(await env.getInteractions()).toContainEqual({
        event_id: eventId,
        denied_reason: 'conversation_active',
      })
    })

    test('ROB-09 competing workers cannot exceed the last available conversation slot', async () => {
      const env = new TestEnv()

      await env.setupAutomation({ automation: guideAutomation(), maxConversationsPerPerson: 1 })

      const eventId = random.eventId()
      await env.enqueueComment({ eventId: random.eventId() })
      await env.enqueueComment({ eventId: random.eventId() })
      await env.processInbox({ workers: 2 })
      expect(await env.getConversations()).toHaveLength(1)
      expect(await env.getActions()).toHaveLength(1)
      await env.processOutbox()
      await env.processOutbox()
      expect(await env.getStepIndex()).toBe(stepNames.waitForEmailDm)
      await env.receiveDm({ text: random.email() })
      await env.processOutbox()
      expect(await env.getFinalStatus()).toBe('completed')
      await env.enqueueComment({ eventId })
      await env.processInbox()
      expect(await env.getInteractions()).toContainEqual({
        event_id: eventId,
        denied_reason: 'conversation_limit',
      })
      expect(await env.getPendingJobs()).toBe(0)
    })

    test.concurrent('ROB-13 a competing post never redirects the original public or private reply', async () => {
      const env = new TestEnv()
      const commentId = random.eventId()
      await env.setupAutomation({ automation: guideAutomation(), commentId })

      const eventId = random.eventId()
      expect(await env.getStepIndex()).toBeUndefined()
      await env.receiveComment({ eventId: commentId })
      expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
      await env.enqueueComment({ eventId, mediaId: random.id() })
      await env.processInbox()
      await env.processOutbox()
      await env.processOutbox()
      expect(await env.getStepIndex()).toBe(stepNames.waitForEmailDm)

      expect(await env.getDeliveries()).toMatchObject([
        { path: `/v27.0/${commentId}/replies` },
        { body: { recipient: { comment_id: commentId } } },
      ])
      expect(await env.getInteractions()).toContainEqual({
        event_id: eventId,
        denied_reason: 'conversation_active',
      })
    })

    test.concurrent('ROB-20 identical comment and DM identifiers on two accounts remain independent', async () => {
      const env = new TestEnv()
      const contactId = random.contactId()
      const commentId = random.eventId()
      const automation = guideAutomation()
      const first = await env.setupAutomation({ automation, contactId, commentId })
      const second = await env.setupAutomation({ automation, contactId, commentId })
      const sharedDm = { eventId: random.eventId(), text: random.email() }
      for (const account of [first, second]) {
        env.selectAccount({ account })
        expect(await env.getStepIndex()).toBeUndefined()
        await env.performInteractions({ interactions: throughPrompt({ commentId }) })
        expect(env.getStepIndexes()).toEqual([
          stepNames.replyToComment,
          stepNames.askForEmailDm,
          stepNames.waitForEmailDm,
        ])
        await env.enqueueDms({ messages: [sharedDm] })
      }
      for (const account of [first, second]) {
        env.selectAccount({ account })
        expect(await env.getFinalStatus()).toBe('waiting')
        expect(await env.getStepIndex()).toBe(stepNames.waitForEmailDm)
        await env.processInbox()
        expect(await env.getStepIndex()).toBe(stepNames.sendGuideDm)
        await env.processOutbox()
        expect(await env.getStepIndex()).toBe(stepNames.completed)
        expect(await env.getFinalStatus()).toBe('completed')
        expect(await env.getInteractions()).toHaveLength(2)
        expect(await env.getDeliveries()).toMatchObject([{}, {}, { path: `/v27.0/${account.accountId}/messages` }])
      }
    })
  })

  describe('Incoming DMs and reply deadlines', () => {
    test.concurrent('E2E-05 and E2E-06 an expired reply stays closed when an independent DM rule also matches', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      expect(await env.getStepIndex()).toBeUndefined()
      await env.performInteractions({ interactions: throughPrompt() })
      expect(env.getStepIndexes()).toEqual([
        stepNames.replyToComment,
        stepNames.askForEmailDm,
        stepNames.waitForEmailDm,
      ])
      await env.setupAdditionalAutomation({
        steps: [incoming, { ...dm, text: random.text() }],
        approval: { input: random.text(), replies: [] },
      })
      const replyTo = (await env.getDelivery({ step: stepNames.askForEmailDm })).result_id!
      await env.expireConversations()
      await env.receiveDm({ text: random.email(), replyTo })
      expect(env.getProcessed()).toBe(true)
      expect(await env.getFinalStatus()).toBe('expired')
      await env.readOutbox()
      expect(env.getOutbox()).toBeUndefined()
    })

    test.concurrent('ROB-01 two distinct simultaneous DMs authorize one guide', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      expect(await env.getStepIndex()).toBeUndefined()
      await env.performInteractions({ interactions: throughPrompt() })
      expect(env.getStepIndexes()).toEqual([
        stepNames.replyToComment,
        stepNames.askForEmailDm,
        stepNames.waitForEmailDm,
      ])
      const { id } = await env.getCurrentConversation()
      await env.enqueueDms({
        messages: Array.from({ length: 2 }, () => ({ eventId: random.eventId(), text: random.email() })),
      })
      await env.processInbox({ workers: 2 })
      expect(env.getJobs()).toEqual([true, true])
      expect(await env.getStepIndex()).toBe(stepNames.sendGuideDm)
      await env.processOutbox()
      expect(env.getProcessed()).toBe(true)
      await env.processOutbox()
      expect(env.getProcessed()).toBe(false)
      expect(await env.getInteractions()).toHaveLength(3)
      expect(await env.getConversations()).toMatchObject([{ id, status: 'completed', step_index: stepNames.completed }])
      expect(await env.getDeliveries()).toMatchObject([{}, {}, { body: { message: { text: guide } } }])
    })

    test.concurrent('ROB-02 an unthreaded DM queued before expiry cannot start a competing automation', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      const eventId = random.eventId()
      expect(await env.getStepIndex()).toBeUndefined()
      await env.performInteractions({ interactions: throughPrompt() })
      expect(env.getStepIndexes()).toEqual([
        stepNames.replyToComment,
        stepNames.askForEmailDm,
        stepNames.waitForEmailDm,
      ])
      await env.setupAdditionalAutomation({
        steps: [incoming, { ...dm, text: random.text() }],
        approval: { input: random.text(), replies: [] },
      })
      const original = await env.getCurrentConversation()
      await env.enqueueDms({ messages: [{ eventId, text: random.email() }] })
      await env.expireConversations()
      await env.processInbox()

      expect(env.getProcessed()).toBe(true)
      expect(await env.getConversations()).toMatchObject([{ id: original.id, status: 'expired' }])
      expect(await env.getInteractions()).toContainEqual({
        event_id: eventId,
        denied_reason: 'conversation_active',
      })
      expect(await env.getPendingJobs()).toBe(0)
    })

    test.concurrent('ROB-03 a queued DM cannot transfer to a replacement conversation for the same contact', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      const eventId = random.eventId()
      expect(await env.getStepIndex()).toBeUndefined()
      await env.performInteractions({ interactions: throughPrompt() })
      expect(env.getStepIndexes()).toEqual([
        stepNames.replyToComment,
        stepNames.askForEmailDm,
        stepNames.waitForEmailDm,
      ])
      const first = await env.getCurrentConversation()
      await env.enqueueDms({ messages: [{ eventId, text: random.email() }] })
      await env.expireConversations()
      const next = await env.receiveComment({ eventId: random.eventId() })
      expect(env.getReceivedConversations()[0].id).not.toBe(first.id)
      await env.processOutbox()
      await env.processOutbox()
      await env.processInbox()
      expect(await env.getConversations()).toContainEqual(
        expect.objectContaining({ id: next.id, status: 'waiting', step_index: stepNames.waitForEmailDm }),
      )
      expect(await env.getInteractions()).toContainEqual({
        event_id: eventId,
        denied_reason: 'conversation_active',
      })
      expect(await env.getPendingJobs()).toBe(0)
    })

    test.concurrent('ROB-15 a DM containing an email during prompt backoff cannot answer an undelivered question', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      const eventId = random.eventId()
      expect(await env.getStepIndex()).toBeUndefined()
      await env.receiveComment()
      expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
      await env.processOutbox()
      expect(await env.getStepIndex()).toBe(stepNames.askForEmailDm)
      await env.processOutbox({ request: async () => new Response(null, { status: 429 }) })
      expect(await env.getActions()).toMatchObject([{ status: 'accepted' }, { status: 'pending', attempts: 1 }])
      await env.receiveDm({ eventId, text: random.email() })
      expect(await env.getStepIndex()).toBe(stepNames.askForEmailDm)
      await env.releaseOutbox()
      await env.processOutbox()

      expect(await env.getInteractions()).toContainEqual({
        event_id: eventId,
        denied_reason: 'conversation_active',
      })
      expect(await env.getFinalStatus()).toBe('waiting')
      expect(await env.getPendingJobs()).toBe(0)
      expect(await env.getDeliveries()).toHaveLength(2)
    })

    test.concurrent('ROB-16 a delayed DM between prompt attempts predates the successful retry', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      expect(await env.getStepIndex()).toBeUndefined()
      await env.receiveComment()
      expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
      await env.processOutbox()
      expect(await env.getStepIndex()).toBe(stepNames.askForEmailDm)
      await env.processOutbox({ request: async () => new Response(null, { status: 429 }) })
      expect(await env.getActions()).toMatchObject([{ status: 'accepted' }, { status: 'pending', attempts: 1 }])
      await env.releaseOutbox()
      await env.processOutbox()
      const retry = new Date(Date.now() - 10000)
      await env.setRetryTime({ step: stepNames.askForEmailDm, at: retry })
      await env.enqueueDms({
        messages: [{ eventId: random.eventId(), text: random.email(), occurredAt: retry.getTime() - 1 }],
      })
      await env.processInbox()
      expect(await env.getFinalStatus()).toBe('waiting')
      expect(await env.getStepIndex()).toBe(stepNames.waitForEmailDm)
      await env.processOutbox()
      expect(env.getProcessed()).toBe(false)
      await env.receiveDm({ text: random.email() })
      await env.processOutbox()
      expect(await env.getFinalStatus()).toBe('completed')
    })
  })

  describe('Rejected deliveries and delayed retries', () => {
    test.concurrent('DEL-06 only the scheduled attempt can retry a confirmed rejection', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      expect(await env.getStepIndex()).toBeUndefined()
      await env.performInteractions({ interactions: throughEmailDm() })
      expect(env.getStepIndexes()).toEqual([
        stepNames.replyToComment,
        stepNames.askForEmailDm,
        stepNames.waitForEmailDm,
        stepNames.sendGuideDm,
      ])
      await env.processOutbox({ request: async () => Response.json({ error: { code: 4 } }, { status: 429 }) })
      const sends = env.getSendCount()
      await env.enqueueDelivery({ step: stepNames.sendGuideDm })
      await env.processOutbox()
      expect(env.getProcessed()).toBe(true)
      expect(env.getSendCount()).toBe(sends)
      await env.releaseOutbox()
      await env.processOutbox()
      expect(env.getProcessed()).toBe(true)
      expect(env.getSendCount()).toBe(sends + 1)
      expect(await env.getFinalStatus()).toBe('completed')
    })

    test.concurrent('DEL-16 transient failures schedule three delayed retries before a single dead letter', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      expect(await env.getStepIndex()).toBeUndefined()
      await env.receiveComment()
      expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
      const request = async () => Response.json({ error: { code: 4 } }, { status: 429 })
      for (const [min, max] of [
        [1.5, 4.5],
        [3.5, 8.5],
        [7.5, 16.5],
      ]) {
        await env.processOutbox({ request })
        expect(env.getProcessed()).toBe(true)
        await env.processOutbox({ request })
        expect(env.getProcessed()).toBe(false)
        expect(await env.getDelays()).toHaveLength(1)
        expect(await env.getNextDelay()).toBeGreaterThanOrEqual(min)
        expect(await env.getNextDelay()).toBeLessThan(max)
        await env.releaseOutbox()
      }
      await env.processOutbox({ request })
      expect(env.getProcessed()).toBe(true)
      await env.processOutbox({ request })
      expect(env.getProcessed()).toBe(false)
      expect(env.getSendCount()).toBe(4)
      expect(await env.getFinalStatus()).toBe('failed')
      expect(await env.getDeadLetters()).toMatchObject([
        { step_index: stepNames.replyToComment, attempts: 4, reason: 'transient_retries_exhausted' },
      ])
    })

    test.concurrent('ROB-10 disabling while a retry is delayed cancels delivery and drains the stale job', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      expect(await env.getStepIndex()).toBeUndefined()
      await env.receiveComment()
      expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
      await env.processOutbox({ request: async () => new Response(null, { status: 429 }) })
      expect(await env.getDelays()).toHaveLength(1)
      await env.disable()
      await env.releaseOutbox()
      await env.processOutbox()
      expect(env.getProcessed()).toBe(true)
      expect(await env.getActions()).toMatchObject([{ status: 'cancelled', attempts: 1 }])
      expect(await env.getDeliveries()).toHaveLength(0)
      expect(await env.getPendingJobs()).toBe(0)
    })
  })

  describe('Delivery receipts and Instagram history', () => {
    test.concurrent('ROB-38 a direct delivery receipt already used by a different DM cannot complete the guide', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      expect(await env.getStepIndex()).toBeUndefined()
      await env.performInteractions({ interactions: throughEmailDm() })
      expect(env.getStepIndexes()).toEqual([
        stepNames.replyToComment,
        stepNames.askForEmailDm,
        stepNames.waitForEmailDm,
        stepNames.sendGuideDm,
      ])
      const id = (await env.getDelivery({ step: stepNames.askForEmailDm })).result_id
      expect(await env.getDelivery({ step: stepNames.askForEmailDm })).toHaveProperty('result_id', expect.any(String))
      await env.processOutbox({
        request: async () => Response.json({ message_id: id, recipient_id: env.getContactId() }),
      })
      expect(await env.getReceiptOwners({ id })).toHaveLength(1)
      expect(await env.getFinalStatus()).not.toBe('completed')
      await env.processOutbox()
      expect(env.getProcessed()).toBe(false)
    })

    test.concurrent('ROB-40 a successful DM receipt for the wrong recipient cannot complete the conversation', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      expect(await env.getStepIndex()).toBeUndefined()
      await env.performInteractions({ interactions: throughEmailDm() })
      expect(env.getStepIndexes()).toEqual([
        stepNames.replyToComment,
        stepNames.askForEmailDm,
        stepNames.waitForEmailDm,
        stepNames.sendGuideDm,
      ])
      await env.processOutbox({
        request: async () => Response.json({ message_id: random.id(), recipient_id: random.contactId() }),
      })

      expect(await env.getDelivery({ step: stepNames.sendGuideDm })).toMatchObject({
        status: 'unknown',
        result_id: null,
        attempts: 1,
      })
      expect(await env.getFinalStatus()).not.toBe('completed')
      await env.processOutbox()
      expect(env.getProcessed()).toBe(false)
    })

    test.concurrent('DEL-08 losing a receipt or an outbox lease cannot authorize a second send', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      expect(await env.getStepIndex()).toBeUndefined()
      await env.receiveComment()
      expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
      const request = async () => {
        await env.releaseOutbox()
        await env.processOutbox({ request })
        throw new Error('connection closed after acceptance')
      }
      await env.processOutbox({ request })
      await env.processOutbox({ request })
      expect(env.getSendCount()).toBe(1)
      expect(env.getProcessed()).toBe(false)
      expect(await env.getActions()).toMatchObject([{ status: 'unknown', attempts: 1 }])
      expect(await env.getDeadLetters()).toEqual([])
    })

    test.concurrent('ROB-06 competing recovery transactions cannot assign a receipt to two contacts', async () => {
      const env = new TestEnv()
      await env.setupAutomation({ automation: guideAutomation() })

      const resultId = random.id()
      for (const contactId of [random.contactId(), random.contactId()]) {
        const run = await env.receiveComment({ contactId })
        expect(env.getReceivedConversations()).toMatchObject([{ step_index: stepNames.replyToComment }])
        await env.claimDelivery({ step: stepNames.replyToComment, conversationId: run.id })
      }
      await env.reconcileWithReceipt({ resultId })

      expect(env.getCandidates()).toHaveLength(2)
      expect(env.getOutcomes()).toEqual(['ambiguous', 'matched'])
      expect(await env.getReceiptOwners({ id: resultId })).toHaveLength(1)
      expect(await env.getActionsAtStep({ step: stepNames.askForEmailDm })).toHaveLength(1)
    })

    test.concurrent('DEL-11 and DEL-12 a lost prompt receipt survives unavailable and delayed history without resending', async () => {
      const env = new TestEnv()
      const contactId = random.contactId()
      await env.setupAutomation({ automation: guideAutomation(), contactId })

      expect(await env.getStepIndex()).toBeUndefined()
      await env.receiveComment()
      expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
      await env.processOutbox()
      expect(await env.getStepIndex()).toBe(stepNames.askForEmailDm)
      await env.processOutbox({
        request: async (...args) => {
          await env.acceptDelivery({ args })
          throw new Error('connection reset after acceptance')
        },
      })
      const deliveries = await env.getDeliveries()
      const promptId = String(deliveries[1].id)
      const { expires_at } = await env.getCurrentConversation()
      expect(await env.getDeliveries()).toMatchObject([
        { body: { message: reply } },
        { body: { message: { text: question } } },
      ])
      expect(await env.getCurrentConversation()).toMatchObject({ expires_at: expect.any(Date) })
      await env.ageAttempt({ step: stepNames.askForEmailDm })
      env.setupHistory({ responses: [new Response(null, { status: 503 }), Response.json({ data: [] })] })
      for (const history_status of ['unavailable', 'not_found']) {
        await env.reconcile()
        expect(env.getRecovery()).toMatchObject([{ status: history_status }])
        expect(await env.getDelivery({ step: stepNames.askForEmailDm })).toMatchObject({
          status: 'unknown',
          result_id: null,
          attempts: 1,
          history_status,
        })
        expect(await env.getCurrentConversation()).toMatchObject({
          status: 'running',
          step_index: stepNames.askForEmailDm,
          expires_at,
        })
        await env.processOutbox()
        expect(env.getProcessed()).toBe(false)
        await env.reconcile()
        expect(env.getRecovery()).toEqual([])
        await env.allowHistoryCheck({ step: stepNames.askForEmailDm })
      }
      await env.reconcile({ workers: 2 })
      expect(env.getRecovery()).toMatchObject([{ status: 'matched', step_index: stepNames.askForEmailDm }])
      expect(env.getHistoryMethods()).toEqual(new Set(['GET']))
      expect(await env.getDelivery({ step: stepNames.askForEmailDm })).toMatchObject({
        status: 'accepted',
        result_id: promptId,
        attempts: 1,
      })
      expect(await env.getCurrentConversation()).toMatchObject({
        status: 'waiting',
        step_index: stepNames.waitForEmailDm,
        expires_at,
      })
      await env.receiveDm({ text: random.email(), replyTo: promptId })
      expect(await env.getStepIndex()).toBe(stepNames.sendGuideDm)
      await env.processOutbox()
      expect(env.getProcessed()).toBe(true)
      await env.processOutbox()
      expect(env.getProcessed()).toBe(false)
      expect(await env.getDeliveries()).toMatchObject([
        ...deliveries,
        { body: { recipient: { id: contactId }, message: { text: guide } } },
      ])
      expect(await env.getFinalStatus()).toBe('completed')
    })

    const matched = {
      historyStatus: 'matched',
      actionStatus: 'accepted',
      conversationStatus: 'completed',
      deliveryCount: 3,
    }

    for (const {
      name,
      attempts,
      ambiguous,
      historyStatus,
      actionStatus,
      conversationStatus,
      deliveryCount,
      retriedAt,
    } of [
      {
        name: 'DEL-08 recover a guide accepted before a 503',
        attempts: 1,
        ambiguous: false,
        ...matched,
        retriedAt: null,
      },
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
        const contactId = random.contactId()
        await env.setupAutomation({ automation: guideAutomation(), contactId })

        expect(await env.getStepIndex()).toBeUndefined()
        await env.performInteractions({ interactions: throughEmailDm() })
        expect(env.getStepIndexes()).toEqual([
          stepNames.replyToComment,
          stepNames.askForEmailDm,
          stepNames.waitForEmailDm,
          stepNames.sendGuideDm,
        ])
        if (attempts === 2) {
          await env.processOutbox({ request: async () => new Response(null, { status: 429 }) })
          await env.processOutbox()
          expect(env.getProcessed()).toBe(false)
          await env.releaseOutbox()
        }
        await env.processOutbox({
          request: async (...args) => {
            await env.acceptDelivery({ args })
            return new Response(null, { status: 503 })
          },
        })
        expect(await env.getDelivery({ step: stepNames.sendGuideDm })).toMatchObject({
          status: 'unknown',
          attempts,
          retried_at: retriedAt,
        })
        expect(await env.getDeliveries()).toHaveLength(3)
        expect(await env.getMessages()).toContainEqual({ recipient: { id: contactId }, message: { text: guide } })
        const deliveries = await env.getDeliveries()
        if (ambiguous) await env.sendExtraDm({ text: env.getDmText({ delivery: deliveries[2] }) })
        await env.ageAttempt({ step: stepNames.sendGuideDm, attempts })
        env.setupHistory()
        await env.reconcile()
        await env.processOutbox()
        expect(env.getProcessed()).toBe(false)
        expect(env.getRecovery()).toMatchObject([{ status: historyStatus, step_index: stepNames.sendGuideDm }])
        expect(await env.getDelivery({ step: stepNames.sendGuideDm })).toMatchObject({
          status: actionStatus,
          history_status: historyStatus,
          result_id: receipt(deliveries[2].id),
          attempts,
        })
        expect(await env.getFinalStatus()).toBe(conversationStatus)
        expect(await env.getDeliveries()).toHaveLength(deliveryCount)
      })
    }
  })

  describe('Worker restarts', () => {
    test.concurrent('DEL-05 restart after a committed webhook and an unconfirmed send without replaying either', {
      timeout: 15000,
    }, async () => {
      const env = new TestEnv()

      const eventId = random.eventId()
      await env.restartWorker({ eventId, automation: guideAutomation() })

      expect(env.getWebhookStatus()).toBe(200)
      expect(env.getRestartError()).toMatchObject({
        message: expect.stringContaining('driver has already been destroyed'),
      })
      expect(env.getPublished()).toMatchObject({ path: `/v27.0/${eventId}/replies`, body: { message: reply } })
      expect(env.getStranded()).toEqual([{ status: 'sending', attempts: 1, result_id: null }])
      expect(env.getCallsBeforeRecovery()).toEqual([])
      expect(env.getRecoveryCalls()).toEqual([
        `GET /v27.0/${eventId}/replies`,
        `POST /v27.0/${env.getAccountId()}/messages`,
      ])
      expect(env.getRestartedDeliveries()).toMatchObject([
        env.getPublished(),
        { body: { recipient: { comment_id: eventId }, message: { text: question } } },
      ])
      expect(env.getRestartedActions()).toMatchObject([
        { status: 'accepted', result_id: String(env.getPublished().id), attempts: 1, history_status: 'matched' },
        { status: 'accepted', result_id: String(env.getRestartedDeliveries()[1].id), attempts: 1 },
      ])
      expect(env.getRestartedConversations()).toMatchObject([
        { status: 'waiting', step_index: stepNames.waitForEmailDm },
      ])
    })

    test.each([
      {
        name: 'private prompt',
        interactions: throughPublicReply,
        next: stepNames.waitForEmailDm,
        step: stepNames.askForEmailDm,
        status: 'waiting',
        sends: 2,
      },
      {
        name: 'final guide',
        interactions: throughEmailDm,
        next: stepNames.completed,
        step: stepNames.sendGuideDm,
        status: 'completed',
        sends: 3,
      },
    ])(
      'ROB-08 recover the $name after restarting between Graph acceptance and receipt commit',
      { timeout: 30000 },
      async ({ step, next, status, sends, interactions }) => {
        const env = new TestEnv()

        await env.restartAfterAcceptance({ step, automation: guideAutomation(), interactions: interactions() })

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
        expect(env.getRestoredConversations()).toMatchObject([{ status, step_index: next }])
        expect(env.getRestoredJobs()).toBe(0)
      },
    )
  })
})
