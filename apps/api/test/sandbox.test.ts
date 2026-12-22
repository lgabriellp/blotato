import { defineSteps, dm, incoming, link, reply, trigger, wait } from '@bloatato/testing/pricing'
import { random } from '@bloatato/testing/random'
import { describe, expect, test } from 'vitest'
import { TestEnv } from './sandbox.test-env.ts'

describe('sandbox comment → public reply', () => {
  test('GAP-09 the comment trigger path runs through the sandbox', async () => {
    const env = new TestEnv()

    const keyword = random.keyword()
    const { steps, stepNames } = defineSteps({
      receiveComment: { ...trigger, keyword },
      replyToComment: { ...reply, text: 'Check your DMs' },
    })
    const session = await env.setupAutomation({
      keyword,
      steps,
      openingIndex: stepNames.receiveComment,
      replyIndex: stepNames.completed,
    })
    expect(await env.getStepIndex({ session })).toBeUndefined()
    await env.sendComment({ session, text: keyword, eventId: session.openingId })
    expect(await env.getStepIndex({ session })).toBe(stepNames.completed)

    expect(env.getStatus()).toBe(200)
    expect(await env.getResponseBody()).toMatchObject({ index: stepNames.completed, test: { status: 'completed' } })
    expect(await env.getActions()).toMatchObject([{ step_index: stepNames.replyToComment }])
  })
})

describe('sandbox comment → public reply → request email → send thanks', () => {
  const { steps, stepNames } = defineSteps({
    receiveComment: trigger,
    replyToComment: { ...reply, text: 'Sent!' },
    askForEmailDm: { ...dm, text: 'Email?' },
    waitForEmailDm: wait,
    sendThanksDm: { ...link, text: 'Thanks!' },
  })
  function draft() {
    const username = random.username()
    const keyword = random.keyword()
    return {
      username,
      keyword,
      openingIndex: stepNames.receiveComment,
      replyIndex: stepNames.waitForEmailDm,
      steps: [{ ...trigger, keyword }, ...steps.slice(1)],
    }
  }
  test('history rejects malformed filters and a saved draft rejects a stale revision or wrong input step', async () => {
    const env = new TestEnv()
    const automation = draft()
    await env.setupHttpServer()
    const session = await env.setupAutomation(automation)
    const tenant = env.getTenantId()
    await env.requestFilters({
      queries: [
        'tenant_id=invalid',
        `tenant_id=${tenant}&session_id=invalid`,
        `tenant_id=${tenant}&conversation_id=invalid`,
      ],
    })
    expect(env.getInvalidFilters()).toEqual([400, 400, 400])
    expect(await env.getStepIndex({ session })).toBeUndefined()
    await env.sendComment({ session, text: automation.keyword, revision: 2 })
    expect(env.getStatus()).toBe(400)
    expect(await env.getStepIndex({ session })).toBeUndefined()
    await env.sendDm({ session, text: automation.keyword })
    expect(env.getStatus()).toBe(400)
    expect(await env.getStepIndex({ session })).toBeUndefined()
  })
  test('sandbox HTTP requests run the saved revision in isolation and keep a separate history per conversation', async () => {
    const env = new TestEnv()
    const automation = draft()
    const { keyword, username } = automation
    const email = random.email()
    await env.setupHttpServer()
    const session = await env.setupAutomation(automation)
    const sessionId = session.session_id
    expect(await env.getStepIndex({ session })).toBeUndefined()
    await env.sendComment({ session, text: random.text() })
    expect(await env.getResponseBody()).toMatchObject({
      index: stepNames.receiveComment,
      test: { session_id: sessionId, conversation_id: null },
    })
    expect(await env.getStepIndex({ session })).toBeUndefined()
    const opening = { session, eventId: random.eventId(), text: keyword }
    for (let attempt = 0; attempt < 2; attempt++) {
      await env.sendComment(opening)
      expect(await env.getResponseBody()).toMatchObject({ index: stepNames.waitForEmailDm })
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
    }
    await env.sendDm({ session, text: random.invalidEmail() })
    expect(await env.getResponseBody()).toMatchObject({ index: stepNames.waitForEmailDm })
    expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
    await env.sendDm({ session, text: email })
    expect(await env.getResponseBody()).toMatchObject({ index: stepNames.completed })
    expect(await env.getStepIndex({ session })).toBe(stepNames.completed)

    const fresh = random.id()
    expect(await env.getStepIndex({ session, sessionId: fresh })).toBeUndefined()
    await env.sendComment({ session, text: keyword, sessionId: fresh })
    expect(await env.getResponseBody()).toMatchObject({ index: stepNames.waitForEmailDm })
    expect(await env.getStepIndex({ session, sessionId: fresh })).toBe(stepNames.waitForEmailDm)
    await env.requestHistory({ tenantId: env.getTenantId() })
    expect(env.getRequestedHistory()).toHaveLength(2)
    expect(env.getRequestedHistory()[0]).toMatchObject({ status: 'waiting', next: { containsEmail: true } })
    expect(env.getRequestedHistory()[0].events[0]).toMatchObject({ rule: { keyword } })
    await env.requestHistory({ tenantId: random.id() })
    expect(env.getRequestedHistory()).toEqual([])
    await env.requestHistory({ tenantId: env.getTenantId(), filter: `&session_id=${sessionId}` })
    expect(env.getRequestedHistory()).toHaveLength(1)
    const selected = env.getRequestedHistory()
    const conversationId = selected[0].conversation_id
    expect(env.getRequestedHistory()[0].conversation_id).toBeTruthy()
    expect(env.getRequestedHistory()[0].conversation_id).not.toBe(sessionId)
    expect(env.getRequestedHistory()[0]).toMatchObject({
      automation_id: env.getAutomationId(),
      name: 'Pricing',
      status: 'completed',
      username,
      events: [
        { type: 'comment.received', status: 'unmatched' },
        { type: 'comment.received', status: 'matched' },
        { type: 'comment.send', status: 'accepted', reply: 'Sent!' },
        { type: 'dm.send', status: 'accepted' },
        { type: 'dm.received', status: 'unmatched' },
        { type: 'dm.received', status: 'matched' },
        { type: 'dm.send', status: 'accepted' },
      ],
    })
    expect(env.getSerializedHistory()).not.toContain(email)
    const filter = `&conversation_id=${conversationId}`
    await env.requestHistory({ tenantId: env.getTenantId(), filter })
    expect(env.getRequestedHistory()).toEqual(selected)
    await env.requestHistory({ tenantId: random.id(), filter })
    expect(env.getRequestedHistory()).toEqual([])
    expect(env.getHistoryStatuses()).toEqual(Array(5).fill(200))
    expect(await env.getConsole()).toMatchObject({
      automations: [{ id: env.getAutomationId(), approved_at: null, enabled_at: null }],
    })
    expect(await env.getInteractions()).toHaveLength(5)
    expect(await env.getConversations()).toHaveLength(2)
    expect(await env.getConversations()).toContainEqual(expect.objectContaining({ id: conversationId }))
    expect(await env.getActions()).toHaveLength(5)
    expect(await env.getLiveInteractions({ tenantId: env.getTenantId() })).toEqual([])
    expect(await env.getLiveConversations({ tenantId: env.getTenantId() })).toEqual([])
    expect(await env.getLiveActions({ tenantId: env.getTenantId() })).toEqual([])
  })
  test('approved and enabled revisions can be previewed without changing the live automation', async () => {
    const env = new TestEnv()
    const automation = draft()
    const { keyword } = automation
    const email = random.email()
    await env.setupHttpServer()
    const session = await env.setupAutomation(automation)
    await env.approve({ input: keyword, replies: [email] })
    for (const enabled of [false, true]) {
      if (enabled) await env.enable()
      const before = await env.getConsole()
      expect(await env.getConsole()).toMatchObject({
        automations: [{ approved_at: expect.any(String), enabled_at: enabledTimestamp(enabled) }],
      })
      const sessionId = random.id()
      expect(await env.getStepIndex({ session, sessionId })).toBeUndefined()
      await env.sendComment({ session, text: keyword, sessionId })
      expect(await env.getResponseBody()).toMatchObject({ index: stepNames.waitForEmailDm })
      expect(await env.getStepIndex({ session, sessionId })).toBe(stepNames.waitForEmailDm)
      await env.sendDm({ session, text: email, sessionId })
      expect(await env.getResponseBody()).toMatchObject({ test: { status: 'completed' } })
      expect(await env.getStepIndex({ session, sessionId })).toBe(stepNames.completed)
      expect(await env.getConsole()).toEqual(before)
    }
    expect(await env.getLiveInteractions({ tenantId: env.getTenantId() })).toEqual([])
    expect(await env.getLiveConversations({ tenantId: env.getTenantId() })).toEqual([])
    expect(await env.getLiveActions({ tenantId: env.getTenantId() })).toEqual([])
  })
})
function enabledTimestamp(enabled: boolean) {
  if (enabled) return expect.any(String)
  return null
}

describe('sandbox DM → request email → receive email → send thanks', () => {
  const { steps, stepNames } = defineSteps({
    receiveDm: incoming,
    askForEmailDm: { ...dm, text: 'Email?' },
    waitForEmailDm: wait,
    sendThanksDm: { ...link, text: 'Thanks!' },
  })

  function emailAutomation() {
    const keyword = random.keyword()
    return {
      keyword,
      steps: [{ ...incoming, keyword }, ...steps.slice(1)],
      openingIndex: stepNames.receiveDm,
      replyIndex: stepNames.waitForEmailDm,
    }
  }

  describe('Starting and continuing a session', () => {
    test('ROB-41 a timely DM matching both rules completes the original conversation once', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      const dm = await env.sendDm({ session, text: `${session.keyword} ${random.email()}` })
      expect(await env.getStepIndex({ session })).toBe(stepNames.completed)

      await env.redeliverDm({ dm })

      expect(env.getStatuses()).toEqual([200, 200])
      expect(await env.getResponseBodies()).toMatchObject(
        Array(2).fill({
          index: stepNames.completed,
          test: { conversation_id: env.getConversationId(), status: 'completed', next: null },
        }),
      )
      expect(await env.getConversations()).toHaveLength(1)
      expect(await env.getActions()).toHaveLength(2)
      expect(await env.getPendingJobs()).toBe(0)
      expect(await env.getStepIndex({ session })).toBe(stepNames.completed)
    })

    test('GAP-11 a username differing only in case continues the same session', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      await env.sendDm({ session, uppercaseUsername: true, text: random.email() })

      expect(env.getStatus()).toBe(200)
      expect(await env.getResponseBody()).toMatchObject({ test: { status: 'completed', username: session.username } })
    })

    test('ROB-25 switching usernames requires a fresh session', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      const username = random.username()
      const before = await env.getHistory()
      await env.sendDm({ session: { ...session, username }, text: random.email() })
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      expect(await env.getHistory()).toEqual(before)

      await env.startSessionWithDm({ session, username })

      expect(env.getStatuses()).toEqual([400, 200])
      expect(await env.getHistory()).toEqual(before)
      expect(await env.getResponseBody()).toMatchObject({
        index: stepNames.waitForEmailDm,
        test: { username, status: 'waiting' },
      })
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
    })

    test.each(['edit', 'archive'])('ROB-26 reject sandbox DMs after an automation %s', async (mode) => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      await env.changeAutomation({ mode })
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      await env.sendDm({ session, text: `${session.keyword} ${random.email()}` })

      expect(env.getStatus()).toBe(400)
      expect(await env.getHistory()).toEqual(env.getSnapshot())
      expect(await env.getPendingJobs()).toBe(0)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
    })

    test('GAP-14 a reply to a failed conversation is rejected cleanly', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      await env.setupStatus({ session, status: 'failed' })
      await env.sendDm({ session, text: random.email() })

      expect(env.getStatus()).toBe(400)
      expect(await env.getResponseBody()).toMatchObject({ error: expect.any(String) })
      expect(await env.getPendingJobs()).toBe(0)
    })

    test('GAP-13 a session stuck in running does not affect a fresh session', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      await env.setupStatus({ session, status: 'running' })
      await env.sendDm({ session, text: random.email() })
      await env.startSessionWithDm({ session, username: session.username })

      expect(env.getStatus({ attempt: 0 })).toBeOneOf([400, 503])
      expect(env.getStatus()).toBe(200)
      expect(await env.getResponseBody()).toMatchObject({
        index: stepNames.waitForEmailDm,
        test: { status: 'waiting' },
      })
    })

    test('ROB-30 restarting completed simulations keeps each session and its actions independent', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      await env.sendDm({ session, text: random.email() })
      expect(await env.getStepIndex({ session })).toBe(stepNames.completed)
      for (let i = 0; i < 2; i++) {
        const next = { ...session, session_id: random.id(), username: random.username() }
        await env.startSessionWithDm({ session, sessionId: next.session_id, username: next.username })
        expect(await env.getStepIndex({ session: next })).toBe(stepNames.waitForEmailDm)
        await env.sendDm({ session: next, text: random.email() })
        expect(await env.getStepIndex({ session: next })).toBe(stepNames.completed)
      }

      expect(env.getStatuses()).toEqual(Array(5).fill(200))
      expect(await env.getDistinctConversations()).toBe(3)
      expect(await env.getConversationStatuses()).toEqual(['completed', 'completed', 'completed'])
      expect(await env.getActionStepsByConversation()).toEqual([
        [stepNames.askForEmailDm, stepNames.sendThanksDm],
        [stepNames.askForEmailDm, stepNames.sendThanksDm],
        [stepNames.askForEmailDm, stepNames.sendThanksDm],
      ])
      expect(await env.getActions()).toHaveLength(6)
      expect(await env.getPendingJobs()).toBe(0)
    })
  })

  describe('Session ownership and history', () => {
    test('ROB-24 a different automation cannot take over a session in the same tenant', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      await env.borrowSession({ text: `${session.keyword} ${random.email()}`, session, sameTenant: true })
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      expect(await env.getHistory()).toEqual(env.getSnapshot())

      await env.sendDm({ session, text: random.email() })

      expect(env.getOtherAutomationId()).not.toBe(env.getAutomationId())
      expect(env.getStatuses()).toEqual([400, 200])
      expect(await env.getStepIndex({ session })).toBe(stepNames.completed)
    })

    test('ROB-23 a session cannot be borrowed by another tenant with a valid automation', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      const tenantId = await env.borrowSession({
        text: `${session.keyword} ${random.email()}`,
        session,
        sameTenant: false,
      })

      expect(env.getStatus()).toBe(400)
      expect(await env.getResponseText()).not.toContain(env.getConversationId())
      expect(await env.getOtherHistory({ tenantId })).toEqual([])
      expect(await env.getHistory()).toEqual(env.getSnapshot())
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
    })

    test('GAP-12 history reads cannot cross tenants by session or conversation ID', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      const other = await env.setupAutomation({ ...emailAutomation(), shared: session })
      expect(await env.getStepIndex({ session: other })).toBeUndefined()
      await env.sendOpeningDm({ session: other })
      expect(env.getOpeningStatus({ session: other })).toBe(200)
      expect(await env.getStepIndex({ session: other })).toBe(stepNames.waitForEmailDm)
      await env.readForeignHistory({ owner: session, other })

      expect(env.getStatuses()).toEqual([200, 200])
      expect(await env.getResponseBody({ attempt: 0 })).toEqual([])
      expect(await env.getResponseBody({ attempt: 1 })).toEqual([])
    })

    test('ROB-29 history filters by conversation before returning the latest 100 test sessions', {
      timeout: 30000,
    }, async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      await env.openSessionsWithDm({ count: 99, text: session.keyword })
      await env.openSessionsWithDm({ count: 1, text: random.text() })

      expect(env.getStatuses()).toEqual(Array(100).fill(200))
      expect(await env.getResponseConversationId()).toBeNull()
      expect(await env.getRecentSessions()).toEqual(env.getSessions())
      expect(await env.getFilteredHistory()).toMatchObject([
        { session_id: env.getSessionId(), conversation_id: env.getConversationId() },
      ])
      expect(await env.getFilteredHistory({ latestSession: true })).toEqual([])
    })

    test('ROB-32 concurrent live and sandbox DMs with identical event and contact IDs stay isolated', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      const accountId = random.id()
      const tenantId = random.id()
      await env.setupLiveAutomation({
        session,
        accountId,
        tenantId,
        approval: { input: session.keyword, replies: [random.email()] },
      })

      const eventId = random.eventId()
      await Promise.all([
        env.sendDm({ session, eventId, text: random.email() }),
        env.processLiveDm({ session, accountId, tenantId, eventId }),
      ])

      expect(env.getInboxProcessed()).toBe(true)
      expect(env.getOutboxProcessed()).toBe(true)
      expect(env.getStatus()).toBe(200)
      expect(env.getSendCount()).toBe(1)
      expect(await env.getSentDm()).toEqual({ recipient: { id: env.getSessionId() }, message: { text: 'Email?' } })
      expect(await env.getLiveConversations({ tenantId })).toMatchObject([{ status: 'waiting' }])
      expect(await env.getConversations()).toMatchObject([{ status: 'completed' }])
      expect(await env.getLiveActions({ tenantId })).toMatchObject([{ result_id: 'live-question' }])
      expect(await env.getOnlyTestReceipts()).toBe(true)
      expect(await env.getPendingJobs()).toBe(0)
      expect(await env.getLiveJobs({ tenantId })).toBe(0)
      expect(await env.getStepIndex({ session })).toBe(stepNames.completed)
    })
  })

  describe('Event IDs and repeated messages', () => {
    test('GAP-10 a retry with upper-case IDs is the same request', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      const dm = { session, text: random.email(), eventId: random.eventId() }

      await env.sendDm(dm)
      await env.sendDm({ ...dm, uppercaseIds: true })

      expect(env.getStatuses()).toEqual([200, 200])
      expect(await env.getActions()).toHaveLength(2)
    })

    test('ROB-22 changing DM text under the same event ID is rejected without mutating the timeline', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      const dm = await env.sendDm({ session, text: random.invalidEmail() })
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      const before = await env.getHistory()

      await env.redeliverDm({ dm, text: `${session.keyword} ${random.email()}` })

      expect(await env.getHistory()).toEqual(before)
      expect(await env.getActions()).toHaveLength(1)
      expect(await env.getRequestOutcome()).toEqual({ statuses: [200, expect.toBeOneOf([400, 409])], pendingJobs: 0 })
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
    })

    test('GAP-02 reusing the opening event ID for a later step is rejected, not a 500', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      await env.sendDm({ session, eventId: session.openingId, text: random.email() })

      expect(env.getStatus()).toBeOneOf([400, 409])
      expect(await env.getActions()).toHaveLength(1)
    })

    test('GAP-01 an event ID already used by another session is rejected, not a 500', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      const other = await env.setupAutomation({ ...emailAutomation(), shared: session })
      expect(await env.getStepIndex({ session: other })).toBeUndefined()
      await env.sendOpeningDm({ session: other })
      expect(env.getOpeningStatus({ session: other })).toBe(200)
      expect(await env.getStepIndex({ session: other })).toBe(stepNames.waitForEmailDm)
      await env.startSessionWithDm({ session: other, username: other.username, eventId: session.openingId })

      expect(env.getStatus()).toBeOneOf([400, 409])
    })

    test('ROB-27 redelivering a DM after losing the response returns the committed result unchanged', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      const dm = await env.sendDm({ session, text: `${session.keyword} ${random.email()}` })
      await env.discardResponse()
      expect(await env.getStepIndex({ session })).toBe(stepNames.completed)

      await env.redeliverDm({ dm })

      expect(env.getStatuses()).toEqual([200, 200])
      expect(await env.getResponseBody()).toEqual({ index: stepNames.completed, test: env.getSnapshot()[0] })
      expect(await env.getInteractions()).toHaveLength(2)
      expect(await env.getActions()).toHaveLength(2)
      expect(await env.getStepIndex({ session })).toBe(stepNames.completed)
    })

    test('ROB-45 retrying the opening DM after an unmatched DM preserves the original conversation', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      await env.sendDm({ session, text: random.invalidEmail() })
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      const before = await env.getHistory()

      await env.redeliverOpeningDm({ session })

      expect(env.getStatuses()).toEqual([200, 200])
      expect(await env.getResponseBody()).toMatchObject({
        index: stepNames.waitForEmailDm,
        test: { conversation_id: env.getConversationId(), status: 'waiting' },
      })
      expect(await env.getHistory()).toEqual(before)
      expect(await env.getActions()).toHaveLength(1)
      expect(await env.getPendingJobs()).toBe(0)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
    })

    test('ROB-46 retrying an older unmatched DM at the same step leaves the timeline unchanged', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      const firstDm = await env.sendDm({ session, text: random.invalidEmail() })
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      await env.sendDm({ session, text: random.invalidEmail() })
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      const before = await env.getHistory()

      await env.redeliverDm({ dm: firstDm })

      expect(env.getStatuses()).toEqual([200, 200, 200])
      expect(await env.getEventStatuses()).toEqual(['matched', 'accepted', 'unmatched', 'unmatched'])
      expect(await env.getResponseStepIndex()).toBe(await env.getResponseStepIndex({ attempt: 0 }))
      expect(await env.getHistory()).toEqual(before)
      expect(await env.getInteractions()).toHaveLength(3)
      expect(await env.getActions()).toHaveLength(1)
      expect(await env.getPendingJobs()).toBe(0)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
    })
  })

  describe('Simultaneous DMs', () => {
    test('GAP-06 opening the same fresh session twice at once with identical IDs is idempotent', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      const sessionId = random.id()

      await env.raceDms({ session, sessionId, eventId: random.eventId() })

      expect(env.getStatuses()).toEqual([200, 200])
      expect(await env.getHistory({ sessionId })).toHaveLength(1)
      expect(await env.getConversations()).toHaveLength(2)
    })

    test('GAP-07 opening the same fresh session twice at once with different IDs keeps one opening', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      const sessionId = random.id()

      await env.raceDms({ session, sessionId })

      expect(env.getSortedStatuses()).toEqual([200, 400])
      expect(await env.getDms({ sessionId })).toHaveLength(1)
    })

    test('ROB-21 two concurrent submissions of the same DM produce one action', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      await env.raceDms({
        sessionId: session.session_id,
        eventId: random.eventId(),
        text: `${session.keyword} ${random.email()}`,
        session,
      })

      expect(env.getStatuses()).toEqual([200, 200])
      expect(await env.getResponseBodies()).toMatchObject(
        Array(2).fill({
          index: stepNames.completed,
          test: { conversation_id: env.getConversationId(), status: 'completed' },
        }),
      )
      expect(await env.getInteractions()).toHaveLength(2)
      expect(await env.getActions()).toMatchObject([
        { step_index: stepNames.askForEmailDm, attempts: 1 },
        { step_index: stepNames.sendThanksDm, attempts: 1 },
      ])
      expect(await env.getPendingJobs()).toBe(0)
      expect(await env.getStepIndex({ session })).toBe(stepNames.completed)
    })

    test('GAP-05 two different replies racing at the same step produce one completion', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      await env.raceDms({ session, sessionId: session.session_id, text: random.email() })

      expect(env.getSortedStatuses()).toEqual([200, 400])
      expect(await env.getConversations()).toMatchObject([{ status: 'completed' }])
      expect(await env.getActions()).toHaveLength(2)
      expect(await env.getPendingJobs()).toBe(0)
    })
  })

  describe('Queueing a DM and retrying delivery', () => {
    test('ROB-28 an incomplete drain leaves the DM queued for a safe retry', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      const dm = await env.sendDmWithDeferredDrain({ text: `${session.keyword} ${random.email()}`, session })
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      await env.redeliverDm({ dm })

      expect(env.getStatuses()).toEqual([503, 200])
      expect(await env.getResponseBody({ attempt: 0 })).toMatchObject({ error: expect.stringContaining('processing') })
      expect(env.getLastEventStatus()).toBe('queued')
      expect(env.getPendingAfterAttempt()).toBe(1)
      expect(await env.getResponseBody()).toMatchObject({ index: stepNames.completed, test: { status: 'completed' } })
      expect(await env.getPendingJobs()).toBe(0)
      expect(await env.getActions()).toHaveLength(2)
      expect(await env.getStepIndex({ session })).toBe(stepNames.completed)
    })

    test('GAP-03 a drain that reports the profile missing fails safely and a retry completes', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      const dm = { session, text: random.email(), eventId: random.eventId() }

      await env.sendDm({ ...dm, drain: 'missing' })
      await env.sendDm(dm)

      expect(env.getStatuses()).toEqual([503, 200])
      expect(await env.getResponseBody()).toMatchObject({ index: stepNames.completed, test: { status: 'completed' } })
      expect(await env.getActions()).toHaveLength(2)
    })

    test('GAP-04 a drain that throws fails safely and a retry completes', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      const dm = { session, text: random.email(), eventId: random.eventId() }

      await env.sendDm({ ...dm, drain: 'throw' })
      await env.sendDm(dm)

      expect(env.getStatuses()).toEqual([500, 200])
      expect(await env.getActions()).toHaveLength(2)
      expect(await env.getPendingJobs()).toBe(0)
    })

    test('ROB-31 a crash after session creation but before enqueue can be retried with the original IDs', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

      const sessionId = random.id()
      const dm = await env.interruptOpeningDm({ sessionId })
      expect(env.getStatuses()).toEqual([500])

      expect(env.getFreshHistory()).toMatchObject([{ conversation_id: null, events: [{ status: 'requested' }] }])
      expect(env.getPendingAfterAttempt()).toBe(0)
      await env.retryOpeningDm({ dm })
      expect(env.getStatuses()).toEqual([500, 200])
      expect(await env.getResponseBody()).toMatchObject({
        index: stepNames.waitForEmailDm,
        test: { session_id: sessionId, status: 'waiting' },
      })
      expect(await env.getConversations()).toHaveLength(2)
      expect(await env.getActions()).toHaveLength(2)
    })
  })

  describe('Reply deadlines', () => {
    test('ROB-47 an expired DM that misses the opening rule returns no actionable step', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      await env.setupExpiration()

      await env.sendDm({ session, text: random.email() })

      expect(env.getStatus()).toBe(200)
      expect(await env.getResponseBody()).toMatchObject({
        test: { conversation_id: env.getConversationId(), status: 'expired', next: null },
      })
      expect(await env.getResponseStepIndex()).toBeNull()
      expect(await env.getActions()).toHaveLength(1)
      expect(await env.getPendingJobs()).toBe(0)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
    })

    test('ROB-42 a late DM matching the opening rule is consumed without starting another conversation', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      await env.setupExpiration()

      await env.sendDm({ session, text: `${session.keyword} ${random.email()}` })

      expect(await env.getConversations()).toMatchObject([{ id: env.getConversationId(), status: 'expired' }])
      expect(await env.getActions()).toHaveLength(1)
      expect(await env.getRequestOutcome()).toEqual({ statuses: [200], pendingJobs: 0 })
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
    })

    test.each([
      ['matching the opening rule', true],
      ['missing the opening rule', false],
    ])(
      'GAP-08 a conversation expiring between prepare and drain (%s) settles without a poison job',
      async (_, matches) => {
        const env = new TestEnv()
        const session = await env.setupAutomation(emailAutomation())
        expect(await env.getStepIndex({ session })).toBeUndefined()
        await env.sendOpeningDm({ session })
        expect(env.getOpeningStatus({ session })).toBe(200)
        expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)

        let text: string = random.email()
        if (matches) text = `${session.keyword} ${text}`
        await env.sendDm({ session, text, drain: 'expire' })

        expect(env.getStatus()).toBeOneOf([200, 400])
        expect(await env.getPendingJobs()).toBe(0)
        expect(await env.getConversations()).toMatchObject([{ status: 'expired' }])
      },
    )

    test('ROB-43 a new sandbox session can start after a queued DM expires', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      await env.sendDmWithDeferredDrain({ text: `${session.keyword} ${random.email()}`, session })
      expect(await env.getPendingJobs()).toBe(1)
      await env.setupExpiration()

      await env.startSessionWithDm({ session })

      expect(env.getStatus()).toBe(200)
      expect(await env.getResponseBody()).toMatchObject({ test: { status: 'waiting' } })
      expect(await env.getResponseConversationId()).not.toBe(env.getConversationId())
      expect(await env.getPendingJobs()).toBe(0)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
    })

    test('ROB-44 an expired sandbox DM cannot block the general worker from processing another profile', async () => {
      const env = new TestEnv()
      const session = await env.setupAutomation(emailAutomation())
      expect(await env.getStepIndex({ session })).toBeUndefined()
      await env.sendOpeningDm({ session })
      expect(env.getOpeningStatus({ session })).toBe(200)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
      await env.sendDmWithDeferredDrain({ text: `${session.keyword} ${random.email()}`, session })
      expect(await env.getPendingJobs()).toBe(1)
      await env.setupExpiration()
      const eventId = random.eventId()
      const tenantId = random.id()
      await env.setupOtherProfile({ eventId, tenantId })

      await env.processJobs()

      expect(env.getEnqueuedCount()).toBe(1)
      expect(await env.getLiveInteractions({ tenantId })).toMatchObject([{ event_id: eventId }])
      expect(await env.getLiveJobs({ tenantId })).toBe(0)
      expect(await env.getPendingJobs()).toBe(0)
      expect(await env.getStepIndex({ session })).toBe(stepNames.waitForEmailDm)
    })
  })
})
