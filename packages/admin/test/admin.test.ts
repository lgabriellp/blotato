import { defineSteps, reply, trigger } from '@bloatato/testing/pricing'
import { random } from '@bloatato/testing/random'
import { expect, test } from 'vitest'
import { TestEnv } from './admin.test-env.ts'

test.concurrent('admin links a verified account and resolves only its exhausted failure without replay', {
  timeout: 30000,
}, async () => {
  const env = new TestEnv()

  await env.setupDatabase()
  const tenantId = await env.createTenant()
  const other = await env.createTenant()
  const accountId = random.accountId()
  await env.runAdmin({ args: ['link', tenantId, accountId] })
  expect(env.getOutput()).toEqual({ tenant_id: tenantId, instagram_account_id: accountId })
  await env.runAdmin({ args: ['link', other, accountId] })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('already linked') })
  await env.openDatabase()
  const keyword = random.keyword()
  const { steps, stepNames } = defineSteps({ receiveComment: { ...trigger, keyword }, replyToComment: reply })
  await env.setupAutomation({ tenantId, steps, approval: { input: keyword, replies: [] } })
  expect(await env.getConversations({ tenantId })).toEqual([])
  const action = await env.receiveComment({ accountId, text: keyword })
  expect(await env.getConversations({ tenantId })).toMatchObject([{ step_index: stepNames.replyToComment }])
  for (let attempt = 0; attempt < 4; attempt++) await env.failDelivery({ action, error: 'transient' })
  await env.runAdmin({ args: ['dead-letters', tenantId] })
  expect(env.getOutput()).toMatchObject([{ ...action, attempts: 4, reason: 'transient_retries_exhausted' }])
  const target = [action.conversation_id, String(stepNames.replyToComment)]
  await env.runAdmin({ args: ['resolve', other, ...target] })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('No matching unresolved') })
  await env.runAdmin({ args: ['resolve', tenantId, ...target] })
  expect(env.getOutput()).toMatchObject({ ...action, resolved_at: expect.any(String) })
  await env.openDatabase()
  expect(await env.getActions({ tenantId })).toMatchObject([{ status: 'failed', attempts: 4 }])
  expect(await env.getConversations({ tenantId })).toMatchObject([{ status: 'failed' }])
})
