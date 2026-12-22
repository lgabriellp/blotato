import {
  defineSteps,
  dm,
  emailRequest,
  incoming,
  legacy,
  link,
  pricingEvents,
  reply,
  trigger,
  wait,
} from '@bloatato/testing/pricing'
import { random } from '@bloatato/testing/random'
import { describe, expect, test } from 'vitest'
import { stale, TestEnv } from './history.test-env.ts'

describe('incoming DM → send DM', () => {
  const { steps, stepNames } = defineSteps({ receiveDm: incoming, sendDm: dm })
  test.concurrent('ROB-37 repeated history outages preserve one send attempt until recovery', async () => {
    const env = new TestEnv()
    await env.setupAutomation({ steps, approval: { input: random.text(), replies: [] } })
    expect(await env.getStepIndex()).toBeUndefined()
    const run = await env.receiveDm({ dm: pricingEvents().message })
    expect(await env.getStepIndex()).toBe(stepNames.sendDm)
    await env.claimDelivery({ run })
    await env.ageAttempt({ step: stepNames.sendDm })
    env.setupLookup({
      async lookupDelivery() {
        throw new Error('offline')
      },
    })
    for (let sweep = 0; sweep < 3; sweep++) {
      await env.reconcile({ accountId: env.getAccountId() })
      expect(env.getRecovery()).toMatchObject([{ status: 'unavailable' }])
      await env.claimDelivery({ run })
      expect(env.getClaim()).toBeUndefined()
      expect(await env.getActions()).toMatchObject([{ status: 'unknown', attempts: 1, result_id: null }])
      await env.allowLookup({ step: stepNames.sendDm })
    }
    env.setupLookup({
      async lookupDelivery() {
        return { status: 'matched', resultId: 'restored' }
      },
    })
    await env.reconcile({ accountId: env.getAccountId() })
    expect(await env.getStepIndex()).toBe(stepNames.completed)
    expect(await env.getActions()).toMatchObject([{ status: 'accepted', attempts: 1, result_id: 'restored' }])
    expect(await env.getConversations()).toMatchObject([{ id: run.id, status: 'completed' }])
  })
  test.concurrent('ROB-36 a history sweep leaves the 21st candidate for the next invocation', async () => {
    const env = new TestEnv()
    await env.setupAutomation({ steps, approval: { input: random.text(), replies: [] } })
    for (let i = 0; i < 21; i++) {
      const run = await env.receiveDm({ dm: pricingEvents().message })
      await env.claimDelivery({ run })
    }
    await env.ageAttempt()
    env.setupLookup({
      async lookupDelivery(query) {
        if (query.type !== 'dm.send') throw new Error('Expected a DM')
        return { status: 'matched', resultId: `receipt-${query.contactId}` }
      },
    })
    for (const count of [20, 1, 0]) {
      await env.reconcile({ accountId: env.getAccountId() })
      expect(env.getRecovery()).toHaveLength(count)
    }
    expect(env.getUniqueConversations()).toBe(21)
    expect(await env.getConversations()).toMatchObject(
      Array(21).fill({ status: 'completed', step_index: stepNames.completed }),
    )
  })
})

describe('incoming DM → two outgoing DMs', () => {
  const { steps, stepNames } = defineSteps({ receiveDm: incoming, firstDm: dm, secondDm: dm })
  test.concurrent('rechecks missing, ambiguous or inaccessible history without sending again or reusing a receipt', async () => {
    const env = new TestEnv()
    await env.setupAutomation({ steps, approval: { input: random.text(), replies: [] } })
    const { message } = pricingEvents()
    expect(await env.getStepIndex()).toBeUndefined()
    const run = await env.receiveDm({ dm: message })
    expect(await env.getStepIndex()).toBe(stepNames.firstDm)
    const claim = (await env.claimDelivery({ run }))!
    const second = (await env.recordReceipt({ claim, result: { resultId: 'used' } }))!
    expect(await env.getStepIndex()).toBe(stepNames.secondDm)
    await env.claimDelivery({ run: second })
    env.setupLookup({
      async lookupDelivery() {
        throw new Error('offline')
      },
    })
    await env.reconcile({ accountId: env.getAccountId() })
    expect(env.getRecovery()).toEqual([])
    await env.ageAttempt({ step: stepNames.secondDm })
    await env.reconcile({ accountId: random.accountId() })
    expect(env.getRecovery()).toEqual([])
    const ids = ['offline', 'missing', 'used', 'confirmed']
    env.setupLookup({
      async lookupDelivery() {
        const resultId = ids.shift()!
        if (resultId === 'offline') throw new Error('offline')
        if (resultId === 'missing') return { status: 'not_found' }
        return { status: 'matched', resultId }
      },
    })
    for (const status of ['unavailable', 'not_found', 'ambiguous', 'matched']) {
      await env.reconcile({ accountId: env.getAccountId() })
      expect(env.getRecovery()).toMatchObject([{ status }])
      await env.reconcile({ accountId: env.getAccountId() })
      expect(env.getRecovery()).toEqual([])
      await env.claimDelivery({ run: second })
      expect(env.getClaim()).toBeUndefined()
      await env.allowLookup({ step: stepNames.secondDm })
    }
    expect(env.getLookups()).toHaveLength(4)
    expect(env.getLookups()[0]).toEqual({
      type: 'dm.send',
      contactId: message.contactId,
      text: dm.text,
      attemptedAt: stale,
    })
    expect(await env.getConversations()).toMatchObject([{ status: 'completed', step_index: stepNames.completed }])
  })
})

describe('comment → public reply → private DM', () => {
  const { steps } = defineSteps({ receiveComment: trigger, replyToComment: reply, askForEmailDm: dm })
  test.concurrent.each([
    ['workers', 1, 2, 'workers'],
    ['receipt', 0, 2, 'direct'],
    ['disable', 0, 1, null],
  ] as const)(
    'history results cannot advance cancelled work, race a receipt or advance twice (%s)',
    async (race, advances, count, receipt) => {
      const env = new TestEnv()
      const { event } = pricingEvents()
      await env.setupAutomation({ steps, approval: { input: event.text, replies: [] } })
      const run = await env.receiveComment({ comment: event })
      const claim = (await env.claimDelivery({ run }))!
      await env.ageAttempt({ step: run.step_index })
      env.setupLookup({
        async lookupDelivery() {
          if (race === 'disable') await env.disable()
          if (race === 'receipt') await env.recordReceipt({ claim, result: { resultId: 'direct' } })
          return { status: 'matched', resultId: race }
        },
      })
      let workers = 1
      if (race === 'workers') workers = 2
      await env.reconcile({ workers, accountId: env.getAccountId() })
      expect(env.getRecovery()).toHaveLength(advances)
      expect(await env.getActions()).toHaveLength(count)
      expect(await env.getActions()).toMatchObject([{ result_id: receipt }, ...Array(count - 1).fill({})])
    },
  )
})

describe('comment → request email → send link', () => {
  const { steps, stepNames } = emailRequest
  test.concurrent('ROB-05 a prompt expires while its history lookup is in flight', async () => {
    const env = new TestEnv()
    const { event } = pricingEvents()
    await env.setupAutomation({ steps, approval: { input: event.text, replies: [random.email()] } })
    expect(await env.getStepIndex()).toBeUndefined()
    const run = await env.receiveComment({ comment: event })
    expect(await env.getStepIndex()).toBe(stepNames.askForEmailDm)
    await env.claimDelivery({ run })
    await env.ageAttempt({ step: stepNames.askForEmailDm })
    env.setupLookup({
      async lookupDelivery() {
        await env.expireConversations()
        return { status: 'matched', resultId: 'late' }
      },
    })
    await env.reconcile({ accountId: env.getAccountId() })
    expect(env.getRecovery()).toEqual([])
    expect(await env.getConversations()).toMatchObject([{ id: run.id, status: 'expired' }])
    expect(await env.getActions()).toMatchObject([{ status: 'unknown', attempts: 1, result_id: null }])
  })
})

describe('comment → public reply → request email → send link', () => {
  const { steps, stepNames } = defineSteps({
    receiveComment: trigger,
    replyToComment: reply,
    askForEmailDm: dm,
    waitForEmailDm: wait,
    sendLinkDm: link,
  })
  test.concurrent('recovers a comment and a lost private reply from history, then routes the next DM exactly once', async () => {
    const env = new TestEnv()
    const { event, message } = pricingEvents()
    await env.setupAutomation({ steps, approval: { input: legacy.keyword, replies: [random.email()] } })
    const accountId = env.getAccountId()
    env.setupGraph({
      async request(input) {
        const path = new URL(String(input)).pathname
        const from = { id: accountId }
        const created_time = stale.toISOString()
        if (path.endsWith('/replies'))
          return Response.json({ data: [{ id: 'public', from, text: reply.text, timestamp: created_time }] })
        if (path.endsWith('/conversations')) return Response.json({ data: [{ id: 'thread' }] })
        if (path.endsWith('/thread'))
          return Response.json({ id: 'thread', messages: { data: [{ id: 'prompt', created_time }] } })
        return Response.json({
          id: 'prompt',
          created_time,
          from,
          to: { data: [{ id: event.contactId }] },
          message: dm.text,
        })
      },
    })
    expect(await env.getStepIndex()).toBeUndefined()
    const run = await env.receiveComment({ comment: event })
    expect(await env.getStepIndex()).toBe(stepNames.replyToComment)
    const first = (await env.claimDelivery({ run }))!
    await env.ageAttempt({ step: stepNames.replyToComment })
    await env.reconcile({ accountId: env.getAccountId() })
    expect(env.getRecovery()).toMatchObject([{ status: 'matched', step_index: stepNames.replyToComment }])
    await env.recordReceipt({ claim: first, result: { resultId: 'late' } })
    expect(env.getReceipt()).toBeUndefined()
    expect(await env.getStepIndex()).toBe(stepNames.askForEmailDm)
    const prompt = (await env.claimDelivery({ run: { ...run, step_index: stepNames.askForEmailDm } }))!
    await env.ageAttempt({ step: stepNames.askForEmailDm })
    const pending = await env.recordReceipt({ claim: prompt, result: { error: 'unknown' } })
    await env.reconcile({ accountId: env.getAccountId() })
    expect(env.getRecovery()).toMatchObject([{ status: 'matched', step_index: stepNames.askForEmailDm }])
    await env.reconcile({ accountId: env.getAccountId() })
    expect(env.getRecovery()).toEqual([])
    expect(env.getRequests()).toEqual([
      `GET /v27.0/${event.eventId}/replies`,
      'GET /v27.0/me/conversations',
      'GET /v27.0/thread',
      'GET /v27.0/prompt',
    ])
    expect(await env.getConversations()).toMatchObject([
      { status: 'waiting', step_index: stepNames.waitForEmailDm, expires_at: pending?.expires_at },
    ])
    const answer = { ...message, replyTo: 'prompt' }
    await env.receiveDm({ dm: answer })
    expect(env.getReceived()).toMatchObject([{ step_index: stepNames.sendLinkDm, id: run.id }])
    await env.receiveDm({ dm: answer })
    expect(env.getReceived()).toEqual([])
    expect(await env.getStepIndex()).toBe(stepNames.sendLinkDm)
    expect(await env.getActions()).toMatchObject([
      { status: 'accepted', result_id: 'public', attempts: 1, history_status: 'matched' },
      { status: 'accepted', result_id: 'prompt', attempts: 1, history_status: 'matched' },
      { status: 'pending', attempts: 0 },
    ])
  })
})
