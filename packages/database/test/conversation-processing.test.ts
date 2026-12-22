import {
  billingRequest,
  dm,
  emailRequest,
  keywordAutomation,
  link,
  privateReply,
  repeatedRequest,
  trigger,
} from '@bloatato/testing/pricing'
import { random } from '@bloatato/testing/random'
import { describe, expect, test } from 'vitest'
import { TestEnv } from './conversation-processing.test-env.ts'

describe('comment → private DM', () => {
  const { steps, stepNames } = privateReply
  test('ROB-17 a permanently failed DM consumes its slot and a higher limit permits only a fresh comment', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation({
      ...keywordAutomation({ steps, keyword }),
      maxConversationsPerPerson: 1,
    })
    expect(await env.getStepIndex({ automation })).toBeUndefined()
    await env.receiveComment({ automation, text: keyword })
    const conversation = env.getStartedConversation({ automation })
    expect(await env.getConversation({ conversation })).toMatchObject({ step_index: stepNames.sendDm })
    const eventId = random.eventId()
    expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({ status: 'pending' })

    const claim = await env.claimDmDelivery({ conversation })
    expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({ status: 'sending' })
    await env.rejectDmDelivery({ claim })
    expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({ status: 'failed' })
    expect(await env.getConversation({ conversation })).toMatchObject({ status: 'failed' })
    const failed = await env.getConversation({ conversation })

    await env.receiveComment({ automation, text: keyword, eventId })
    expect(env.getResult()).toEqual([])
    await env.replaceAutomation({
      conversation,
      ...keywordAutomation({ steps, keyword }),
      maxConversationsPerPerson: 2,
    })
    expect(await env.getConversation({ conversation })).toEqual(failed)
    await env.receiveComment({ automation, text: keyword, eventId })
    expect(env.getResult()).toEqual([])

    await env.receiveComment({ automation, text: keyword })
    const fresh = env.getStartedConversation({ automation })
    expect(await env.getConversation({ conversation: fresh })).toMatchObject({ automation_revision: 2 })
    expect(await env.getConversation({ conversation })).toEqual(failed)
    expect(await env.getConversations({ conversation })).toHaveLength(2)
  })
})

describe('comment → request email → send link', () => {
  const { steps, stepNames } = emailRequest
  test('a private DM stays on its delivery step until the receipt arrives', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(keywordAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()
    await env.receiveComment({ automation, text: keyword })
    const conversation = env.getStartedConversation({ automation })
    expect(await env.getConversation({ conversation })).toMatchObject({ step_index: stepNames.askForEmailDm })
    expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({
      step_index: stepNames.askForEmailDm,
      status: 'pending',
      attempts: 0,
    })

    const claim = await env.claimDmDelivery({ conversation })
    expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({
      step_index: stepNames.askForEmailDm,
      status: 'sending',
      attempts: 1,
    })
    expect(await env.getConversation({ conversation })).toMatchObject({ step_index: stepNames.askForEmailDm })

    await env.confirmDmDelivery({ claim })
    expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({
      step_index: stepNames.askForEmailDm,
      status: 'accepted',
      attempts: 1,
    })
    expect(await env.getConversation({ conversation })).toMatchObject({
      step_index: stepNames.waitForEmailDm,
      status: 'waiting',
    })
  })

  test('ROB-14 an email DM at the exact expiration timestamp is too late', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(keywordAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()
    await env.receiveComment({ automation, text: keyword })
    const conversation = env.getStartedConversation({ automation })
    expect(await env.getConversation({ conversation })).toMatchObject({ step_index: stepNames.askForEmailDm })
    const prompt = await env.claimDmDelivery({ conversation })
    await env.confirmDmDelivery({ claim: prompt })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForEmailDm)
    const deadline = (await env.getConversation({ conversation })).expires_at!
    expect(await env.getConversation({ conversation })).toMatchObject({
      step_index: stepNames.waitForEmailDm,
      status: 'waiting',
    })

    await env.receiveEmailDmAtDeadline({ conversation, deadline })

    expect(env.getStatusBeforeDeadline()).toBe('waiting')
    expect(env.getResult()).toEqual([])
    expect(await env.getConversation({ conversation })).toMatchObject({
      status: 'expired',
      finished_at: deadline,
      step_index: stepNames.waitForEmailDm,
    })
    expect(await env.getDmDeliveries({ conversation })).toHaveLength(1)
  })

  test('ROB-18 a replay cannot reopen an expired conversation while the fresh prompt is pending', async () => {
    const env = new TestEnv()
    const openingId = random.eventId()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(keywordAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()
    await env.receiveComment({ automation, text: keyword, eventId: openingId })
    const conversation = env.getStartedConversation({ automation })
    expect(await env.getConversation({ conversation })).toMatchObject({ step_index: stepNames.askForEmailDm })
    const prompt = await env.claimDmDelivery({ conversation })
    await env.confirmDmDelivery({ claim: prompt })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForEmailDm)
    expect(await env.getConversation({ conversation })).toMatchObject({ status: 'waiting' })

    await env.expireConversation({ conversation })
    expect(await env.getConversation({ conversation })).toMatchObject({ status: 'expired' })

    await env.receiveComment({ automation, text: keyword })
    const fresh = env.getStartedConversation({ automation })
    expect(await env.getLatestDmDelivery({ conversation: fresh })).toMatchObject({
      step_index: stepNames.askForEmailDm,
      status: 'pending',
    })

    await env.receiveComment({ automation, text: keyword, eventId: openingId })
    expect(env.getResult()).toEqual([])
    const claim = await env.claimDmDelivery({ conversation: fresh })
    await env.confirmDmDelivery({ claim })
    expect(await env.getConversations({ conversation })).toHaveLength(2)
    expect(await env.getConversation({ conversation })).toMatchObject({ status: 'expired' })
    expect(await env.getConversation({ conversation: fresh })).toMatchObject({
      status: 'waiting',
      step_index: stepNames.waitForEmailDm,
    })
  })
})

describe('comment → request email twice → send link', () => {
  const { steps, stepNames } = repeatedRequest
  test('ROB-12 replaying an email DM creates no additional delivery', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(keywordAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()
    await env.receiveComment({ automation, text: keyword })
    const conversation = env.getStartedConversation({ automation })
    expect(await env.getConversation({ conversation })).toMatchObject({ step_index: stepNames.askForEmailDm })
    const prompt = await env.claimDmDelivery({ conversation })
    await env.confirmDmDelivery({ claim: prompt })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForEmailDm)
    const eventId = random.eventId()
    const text = random.email()
    expect(await env.getDmDeliveries({ conversation })).toHaveLength(1)

    await env.receiveEmailDm({ conversation, eventId, text })
    expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({
      step_index: stepNames.askAgainDm,
      status: 'pending',
    })
    const claim = await env.claimDmDelivery({ conversation })
    await env.confirmDmDelivery({ claim })
    expect(await env.getConversation({ conversation })).toMatchObject({
      step_index: stepNames.waitForSecondEmailDm,
      status: 'waiting',
    })
    const deliveries = await env.getDmDeliveries({ conversation })

    await env.receiveEmailDm({ conversation, eventId, text })
    expect(env.getResult()).toEqual([])
    expect(await env.getDmDeliveries({ conversation })).toEqual(deliveries)

    await env.receiveEmailDm({ conversation, text })
    expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({
      step_index: stepNames.sendLinkDm,
      status: 'pending',
    })
    const final = await env.claimDmDelivery({ conversation })
    await env.confirmDmDelivery({ claim: final })
    expect(await env.getConversation({ conversation })).toMatchObject({ status: 'completed' })
    expect(await env.getDmDeliveries({ conversation })).toHaveLength(3)
  })

  test('ROB-19 two replacements preserve the original DM prompts, reply window and final response', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(keywordAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()
    await env.receiveComment({ automation, text: keyword })
    const conversation = env.getStartedConversation({ automation })
    expect(await env.getConversation({ conversation })).toMatchObject({ step_index: stepNames.askForEmailDm })
    const prompt = await env.claimDmDelivery({ conversation })
    await env.confirmDmDelivery({ claim: prompt })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForEmailDm)
    const original = await env.getConversation({ conversation })
    expect(await env.getConversation({ conversation })).toMatchObject({
      step_index: stepNames.waitForEmailDm,
      automation_revision: 1,
    })

    await env.replaceAutomation({ conversation, ...keywordAutomation({ steps: emailRequest.steps, keyword }) })
    expect(await env.getConversation({ conversation })).toEqual(original)
    await env.replaceAutomation({
      conversation,
      ...keywordAutomation({ steps: [trigger, { ...dm, text: 'Latest' }], keyword }),
    })
    expect(await env.getConversation({ conversation })).toEqual(original)

    await env.receiveEmailDm({ conversation })
    expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({
      step_index: stepNames.askAgainDm,
      status: 'pending',
    })
    const question = await env.claimDmDelivery({ conversation })
    expect(env.getClaimedDm({ claim: question })).toEqual(dm)
    await env.confirmDmDelivery({ claim: question })
    expect(await env.getConversation({ conversation })).toMatchObject({
      automation_revision: 1,
      reply_days: 1,
      step_index: stepNames.waitForSecondEmailDm,
    })
    expect(await env.getReplyWindow({ conversation })).toBe(86400000)

    await env.receiveEmailDm({ conversation })
    expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({
      step_index: stepNames.sendLinkDm,
      status: 'pending',
    })
    const final = await env.claimDmDelivery({ conversation })
    expect(env.getClaimedDm({ claim: final })).toEqual(link)
    await env.confirmDmDelivery({ claim: final })
    expect(await env.getConversation({ conversation })).toMatchObject({ status: 'completed' })

    await env.receiveComment({ automation, text: keyword })
    const fresh = env.getStartedConversation({ automation })
    expect(await env.getConversation({ conversation: fresh })).toMatchObject({ automation_revision: 3 })
    const latest = await env.claimDmDelivery({ conversation: fresh })
    expect(env.getClaimedDm({ claim: latest })).toEqual({ ...dm, text: 'Latest' })
  })
})
describe('comment → request email, confirmation and billing email → send link', () => {
  const { steps, stepNames } = billingRequest
  test('ROB-11 each email DM schedules one delivery on the original conversation', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(keywordAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()
    await env.receiveComment({ automation, text: keyword })
    const conversation = env.getStartedConversation({ automation })
    expect(await env.getConversation({ conversation })).toMatchObject({ step_index: stepNames.askForEmailDm })
    const prompt = await env.claimDmDelivery({ conversation })
    await env.confirmDmDelivery({ claim: prompt })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForEmailDm)
    expect(await env.getConversation({ conversation })).toMatchObject({
      step_index: stepNames.waitForEmailDm,
      status: 'waiting',
    })

    for (const [step, next] of [
      [stepNames.askForConfirmationDm, stepNames.waitForConfirmationDm],
      [stepNames.askForBillingEmailDm, stepNames.waitForBillingEmailDm],
      [stepNames.sendLinkDm, stepNames.completed],
    ]) {
      await env.receiveEmailDm({ conversation })
      expect(env.getResult()).toMatchObject([{ id: conversation.id, step_index: step }])
      expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({ step_index: step, status: 'pending' })

      const claim = await env.claimDmDelivery({ conversation })
      expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({ step_index: step, status: 'sending' })
      await env.confirmDmDelivery({ claim })
      expect(await env.getConversation({ conversation })).toMatchObject({ step_index: next })
      if (step !== stepNames.sendLinkDm)
        expect(await env.getConversation({ conversation })).toMatchObject({ status: 'waiting' })
    }
    expect(await env.getConversation({ conversation })).toMatchObject({ status: 'completed' })
    expect(await env.getDmDeliveries({ conversation })).toMatchObject(
      [
        stepNames.askForEmailDm,
        stepNames.askForConfirmationDm,
        stepNames.askForBillingEmailDm,
        stepNames.sendLinkDm,
      ].map((step_index) => ({ step_index, status: 'accepted' })),
    )
  })

  test('ROB-04 an early email DM deferred for the first prompt cannot answer the third', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(keywordAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()
    await env.receiveComment({ automation, text: keyword })
    const conversation = env.getStartedConversation({ automation })
    expect(await env.getConversation({ conversation })).toMatchObject({ step_index: stepNames.askForEmailDm })
    const eventId = random.eventId()
    expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({ status: 'pending' })

    const first = await env.claimDmDelivery({ conversation })
    expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({ status: 'sending' })
    await env.receiveEarlyEmailDm({ conversation, eventId })
    expect(env.getVisibleCount()).toBe(1)
    expect(await env.getDmOutcome({ conversation, eventId })).toBe('deferred')
    await env.confirmDmDelivery({ claim: first })
    expect(await env.getConversation({ conversation })).toMatchObject({
      status: 'waiting',
      step_index: stepNames.waitForEmailDm,
    })

    for (const [step, next] of [
      [stepNames.askForConfirmationDm, stepNames.waitForConfirmationDm],
      [stepNames.askForBillingEmailDm, stepNames.waitForBillingEmailDm],
    ]) {
      await env.receiveEmailDm({ conversation })
      expect(await env.getLatestDmDelivery({ conversation })).toMatchObject({ step_index: step, status: 'pending' })
      const claim = await env.claimDmDelivery({ conversation })
      await env.confirmDmDelivery({ claim })
      expect(await env.getConversation({ conversation })).toMatchObject({ status: 'waiting', step_index: next })
    }
    const before = await env.getConversation({ conversation })

    await env.processDeferredDm({ conversation })

    expect(env.getQueuedPrompt()).toEqual({ conversation_id: conversation.id, step_index: stepNames.askForEmailDm })
    expect(env.getResult()).toEqual([])
    expect(await env.getConversation({ conversation })).toEqual(before)
    expect(await env.getDmDeliveries({ conversation })).toHaveLength(3)
    expect(await env.getDmOutcome({ conversation, eventId })).toBe('ignored')
  })
})
