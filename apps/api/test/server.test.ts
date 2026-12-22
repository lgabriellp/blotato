import { random } from '@bloatato/testing/random'
import { expect, test } from 'vitest'
import { signedComment, TestEnv, tokenHash } from './server.test-env.ts'

test('malformed JSON is a client error but internal syntax errors reach Hono', async () => {
  const env = new TestEnv()

  const reason = 'private internal failure'
  env.setupDatabaseFailure({ error: new SyntaxError(reason) })
  const request = { path: '/api/console', method: 'POST' }
  await env.request({ ...request, body: '{' })
  expect(env.getStatus()).toBe(400)
  expect(env.getDatabaseCalls()).toBe(0)
  await env.request({ ...request, body: '{}' })
  expect(env.getStatus()).toBe(500)
  expect(await env.getText()).not.toContain(reason)
})

test('local drain requires a bearer token and processes only the selected test profile', async () => {
  const env = new TestEnv()

  const token = random.token()
  const liveId = random.id()
  const testId = random.id()
  await env.setupDatabase({ settings: { SMOKE_TOKEN_HASH: tokenHash(token) } })
  for (const tenantId of [liveId, testId]) {
    const accountId = random.accountId()
    await env.setupProfile({ tenantId, accountId, test: tenantId === testId })
    await env.enqueueComment({ tenantId, accountId })
  }
  await env.drain({ tenantId: random.text(), token })
  expect(env.getStatus()).toBe(404)
  await env.drain({ tenantId: testId, token: random.token() })
  expect(env.getStatus()).toBe(401)
  expect(env.getDatabaseCalls()).toBe(0)
  await env.drain({ tenantId: liveId, token })
  expect(env.getStatus()).toBe(404)
  expect(await env.getPendingJobs({ tenantId: testId })).toBe(1)
  await env.drain({ tenantId: testId, token })
  expect(await env.getJson()).toEqual({ tenant_id: testId, pending: 0 })
  expect(await env.getPendingJobs({ tenantId: liveId })).toBe(1)
})

test('local HTTP routes reject unscoped drains, unsupported methods and malformed JSON', async () => {
  const env = new TestEnv()
  await env.setupDatabase({ settings: {} })
  await env.setupServer()
  await env.request({ path: '/drain', method: 'POST' })
  expect(env.getStatus()).toBe(404)
  for (const method of ['DELETE', 'HEAD']) {
    await env.request({ path: '/api/console', method })
    expect(env.getStatus()).toBe(405)
  }
  await env.request({ path: '/api/console', method: 'POST', body: '{' })
  expect(env.getStatus()).toBe(400)
  await env.request({ path: '/api/health', method: 'POST' })
  expect(env.getAllowedMethods()).toBe('GET')
  await env.request({ path: '/api/health' })
  expect(await env.getJson()).toEqual({ status: 'ok' })
})

test('local API preserves signed webhook bytes and wakes the worker on the console database', async () => {
  const env = new TestEnv()

  const secret = random.token()
  const token = random.token()
  await env.setupDatabase({ settings: { INSTAGRAM_APP_SECRET: secret, INSTAGRAM_VERIFY_TOKEN: token } })
  await env.setupServer()
  const profile = { type: 'tenant', name: 'North', handle: random.username() }
  await env.request({ path: '/api/console', method: 'POST', body: JSON.stringify(profile) })
  const { tenant_id: tenantId } = await env.getJson()
  await env.request({ path: '/api/console' })
  expect(await env.getJson()).toMatchObject({ tenants: [{ tenant_id: tenantId }] })
  const accountId = random.accountId()
  await env.linkAccount({ tenantId, accountId })
  const challenge = random.token()
  await env.request({ path: `/api/instagram?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=${challenge}` })
  expect(await env.getText()).toBe(challenge)
  const eventId = random.eventId()
  const comment = signedComment({ eventId, account: accountId, secret })
  await env.request({ ...comment, body: `${comment.body} ` })
  expect(env.getStatus()).toBe(403)
  await env.request(comment)
  expect(env.getStatus()).toBe(200)
  expect(await env.getInteractions({ tenantId })).toMatchObject([{ event_id: eventId }])
})
