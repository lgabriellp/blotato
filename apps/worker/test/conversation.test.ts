import { defineSteps, dm, emailAutomation, incoming, link, reply, trigger, wait } from '@bloatato/testing/pricing'
import { type Keyword, random } from '@bloatato/testing/random'
import { describe, expect, test } from 'vitest'
import { TestEnv } from './conversation.test-env.ts'

function commentThenEmail({ keyword }: { keyword: Keyword }) {
  return [{ comment: keyword }, { dm: random.email() }]
}

describe('receive a DM → send link', () => {
  const { steps, stepNames } = defineSteps({ receiveDm: incoming, sendLinkDm: link })

  test('a DM alone can start and complete a conversation', async () => {
    const env = new TestEnv()
    const automation = await env.setupAutomation({ steps, approval: { input: random.text(), replies: [] } })
    expect(await env.getStepIndex({ automation })).toBeUndefined()

    await env.receiveDm({ automation, text: random.text() })

    expect(await env.getStepIndex({ automation })).toBe(stepNames.completed)
    expect(await env.getSentDms({ automation })).toEqual([{ text: link.text }])
  })
})

describe('comment → ask for email by DM → receive email → send link', () => {
  const { steps, stepNames } = defineSteps({
    receiveComment: trigger,
    askForEmailDm: dm,
    waitForEmailDm: wait,
    sendLinkDm: link,
  })

  test('a comment without the keyword starts no conversation', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(emailAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()

    await env.receiveComment({ automation, text: random.text() })

    expect(await env.getStepIndex({ automation })).toBeUndefined()
    expect(await env.getConversationIds({ automation })).toEqual([])
    expect(await env.getSentDms({ automation })).toEqual([])
  })

  test('a matching comment starts one conversation and asks for an email by DM', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(emailAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()
    expect(await env.getConversationIds({ automation })).toEqual([])

    await env.receiveComment({ automation, text: keyword })

    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForEmailDm)
    expect(await env.getConversationIds({ automation })).toHaveLength(1)
    expect(await env.getSentDms({ automation })).toEqual([{ text: dm.text }])
  })

  test('a valid email DM sends the link and advances past the last step', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(emailAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()

    await env.performInteractions({ automation, interactions: commentThenEmail({ keyword }) })

    expect(env.getStepIndexes()).toEqual([stepNames.waitForEmailDm, stepNames.completed])
    expect(await env.getSentDms({ automation })).toEqual([{ text: dm.text }, { text: link.text }])
  })

  test('an invalid email DM keeps the same question open until a valid email arrives', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(emailAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()

    await env.receiveComment({ automation, text: keyword })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForEmailDm)
    const sent = await env.getSentDms({ automation })

    await env.receiveDm({ automation, text: random.invalidEmail() })

    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForEmailDm)
    expect(await env.getSentDms({ automation })).toEqual(sent)

    await env.receiveDm({ automation, text: random.email() })

    expect(await env.getStepIndex({ automation })).toBe(stepNames.completed)
    expect(await env.getSentDms({ automation })).toEqual([...sent, { text: link.text }])
  })

  test('ROB-18 a fresh comment after expiration starts a separate conversation and the old comment stays consumed', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(emailAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()

    const original = await env.receiveComment({ automation, text: keyword })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForEmailDm)

    await env.expireConversations({ automation })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForEmailDm)

    const fresh = await env.receiveComment({ automation, text: keyword })
    expect(await env.getStepIndex({ automation, openedBy: fresh })).toBe(stepNames.waitForEmailDm)
    expect(await env.getStepIndex({ automation, openedBy: original })).toBe(stepNames.waitForEmailDm)
    const ids = await env.getConversationIds({ automation })
    expect(await env.getConversationIds({ automation })).toHaveLength(2)

    await env.redeliverComment({ automation, comment: original })
    expect(await env.getStepIndex({ automation, openedBy: original })).toBe(stepNames.waitForEmailDm)
    expect(await env.getStepIndex({ automation, openedBy: fresh })).toBe(stepNames.waitForEmailDm)
    expect(await env.getConversationIds({ automation })).toEqual(ids)
    expect(await env.getSentDms({ automation })).toEqual([{ text: dm.text }, { text: dm.text }])
  })
})

describe('comment → public reply → ask for email by DM → receive email → send link', () => {
  const { steps, stepNames } = defineSteps({
    receiveComment: trigger,
    replyToComment: reply,
    askForEmailDm: dm,
    waitForEmailDm: wait,
    sendLinkDm: link,
  })

  test('the opening comment advances past both a public reply and a private DM', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(emailAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()

    await env.receiveComment({ automation, text: keyword })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForEmailDm)
    expect(await env.getPublicReplies({ automation })).toEqual([reply.text])
    expect(await env.getSentDms({ automation })).toEqual([{ text: dm.text }])

    await env.receiveDm({ automation, text: random.email() })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.completed)
    expect(await env.getSentDms({ automation })).toEqual([{ text: dm.text }, { text: link.text }])
  })
})

describe('comment → ask for the same email twice by DM → send link', () => {
  const { steps, stepNames } = defineSteps({
    receiveComment: trigger,
    askForEmailDm: dm,
    waitForEmailDm: wait,
    askAgainDm: dm,
    waitForSecondEmailDm: wait,
    sendLinkDm: link,
  })

  test('ROB-12 a replay cannot answer the next question but a fresh DM with identical text can', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(emailAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()

    await env.receiveComment({ automation, text: keyword })
    const text = random.email()
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForEmailDm)

    const answer = await env.receiveDm({ automation, text })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForSecondEmailDm)
    const sent = [{ text: dm.text }, { text: dm.text }]
    expect(await env.getSentDms({ automation })).toEqual(sent)

    await env.redeliverDm({ automation, dm: answer })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForSecondEmailDm)
    expect(await env.getSentDms({ automation })).toEqual(sent)

    await env.receiveDm({ automation, text })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.completed)
    expect(await env.getSentDms({ automation })).toEqual([...sent, { text: link.text }])
  })
})

describe('comment → collect email, confirmation and billing email by DM → send link', () => {
  const confirm = { ...dm, text: 'Confirm email' }
  const billing = { ...dm, text: 'Billing email?' }
  const { steps, stepNames } = defineSteps({
    receiveComment: trigger,
    askForEmailDm: dm,
    waitForEmailDm: wait,
    askForConfirmationDm: confirm,
    waitForConfirmationDm: wait,
    askForBillingEmailDm: billing,
    waitForBillingEmailDm: wait,
    sendLinkDm: link,
  })

  test('an invalid confirmation DM leaves the second question open', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(emailAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()

    await env.performInteractions({ automation, interactions: commentThenEmail({ keyword }) })
    expect(env.getStepIndexes()).toEqual([stepNames.waitForEmailDm, stepNames.waitForConfirmationDm])
    const sent = await env.getSentDms({ automation })

    await env.receiveDm({ automation, text: random.invalidEmail() })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForConfirmationDm)
    expect(await env.getSentDms({ automation })).toEqual(sent)
  })

  test('ROB-11 three consecutive questions each consume one matching email DM', async () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const automation = await env.setupAutomation(emailAutomation({ steps, keyword }))
    expect(await env.getStepIndex({ automation })).toBeUndefined()

    await env.receiveComment({ automation, text: keyword })
    const ids = await env.getConversationIds({ automation })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForEmailDm)

    await env.receiveDm({ automation, text: random.email() })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForConfirmationDm)
    expect(await env.getSentDms({ automation })).toEqual([{ text: dm.text }, { text: confirm.text }])

    await env.receiveDm({ automation, text: random.email() })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.waitForBillingEmailDm)
    expect(await env.getSentDms({ automation })).toHaveLength(3)

    await env.receiveDm({ automation, text: random.email() })
    expect(await env.getStepIndex({ automation })).toBe(stepNames.completed)
    expect(await env.getConversationIds({ automation })).toEqual(ids)
    expect(await env.getSentDms({ automation })).toEqual([dm, confirm, billing, link].map(({ text }) => ({ text })))
  })
})
