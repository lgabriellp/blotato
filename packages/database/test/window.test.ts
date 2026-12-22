import { InputError } from '@bloatato/contracts'
import { emailRequest, legacy, link } from '@bloatato/testing/pricing'
import { random } from '@bloatato/testing/random'
import { describe, expect, test } from 'vitest'
import { TestEnv } from './window.test-env.ts'

describe('comment → request email by DM → send link within the configured reply window', () => {
  const { steps, stepNames } = emailRequest
  const config = { name: legacy.name, cover: 1, steps }
  const day = 86400000

  test.concurrent('WF-11 older workflows default to seven days and only valid edits replace them', async () => {
    const env = new TestEnv()
    await env.setupTenant()
    const id = await env.saveAutomation({ config })
    expect(await env.getAutomation({ id })).toMatchObject({ draft_config: { replyDays: 7 } })
    await env.setupLegacyConfig({ id, config })
    expect(await env.getAutomation({ id })).toMatchObject({ draft_config: { replyDays: 7 } })
    for (const replyDays of [null, '', 0, -1, 1.5, '7', 366]) {
      await env.tryEdit({ id, revision: 1, config, replyDays })
      expect(env.getError()).toBeInstanceOf(InputError)
    }
    await env.saveAutomation({ id, revision: 1, config: { ...config, replyDays: 365 } })
    expect(await env.getAutomation({ id })).toMatchObject({ revision: 2, draft_config: { replyDays: 365 } })
  })

  test.concurrent('WF-11 existing waits and pending prompts keep their version’s deadline', async () => {
    const env = new TestEnv()
    await env.setupTenant()
    const text = legacy.keyword
    const originalContact = random.contactId()
    const newContact = random.contactId()
    const id = await env.setupAutomation({
      config: { ...config, replyDays: 7 },
      approval: { input: text, replies: [random.email()] },
    })
    const first = await env.receiveComment({ contactId: originalContact, text })
    expect(env.getReceived()).toMatchObject([{ step_index: stepNames.askForEmailDm }])
    const original = await env.deliverDm({ run: first })
    const originalWait = {
      step_index: stepNames.waitForEmailDm,
      status: 'waiting',
      reply_days: 7,
      automation_revision: 1,
    }
    expect(env.getResult()).toMatchObject(originalWait)
    expect(env.getWindowMs()).toBe(7 * day)
    const pending = await env.receiveComment({ text })
    expect(env.getReceived()).toMatchObject([{ step_index: stepNames.askForEmailDm }])

    await env.setupAutomation({
      id,
      revision: 1,
      config: { ...config, replyDays: 1 },
      approval: { input: text, replies: [random.email()] },
    })
    expect(await env.getConversation({ id: original.id })).toEqual(original)
    await env.tryRewrite({ id: original.id, days: 1 })
    expect(env.getError()).toMatchObject({
      message: expect.stringContaining('Cannot replay or rewrite a conversation'),
    })
    await env.deliverDm({ run: pending })
    expect(env.getResult()).toMatchObject(originalWait)
    expect(env.getWindowMs()).toBe(7 * day)
    const current = await env.receiveComment({ contactId: newContact, text })
    expect(env.getReceived()).toMatchObject([{ step_index: stepNames.askForEmailDm }])
    await env.deliverDm({ run: current })
    expect(env.getResult()).toMatchObject({ ...originalWait, reply_days: 1, automation_revision: 2 })
    expect(env.getWindowMs()).toBe(day)

    await env.advanceDeadlines({ days: 2 })
    const resumed = await env.receiveDm({ contactId: originalContact, text: random.email() })
    expect(env.getReceived()).toMatchObject([{ id: original.id, step_index: stepNames.sendLinkDm }])
    await env.deliverDm({ run: resumed })
    expect(env.getDeliveredDm()).toEqual(link)
    expect(env.getResult()).toMatchObject({ id: original.id, status: 'completed', step_index: stepNames.completed })
    await env.receiveDm({ contactId: newContact, text: random.email() })
    expect(env.getReceived()).toEqual([])
    expect(await env.getConversation({ id: current.id })).toMatchObject({
      status: 'expired',
      step_index: stepNames.waitForEmailDm,
    })
  })
})
