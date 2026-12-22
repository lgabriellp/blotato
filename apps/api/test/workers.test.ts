import { random } from '@blotato/testing/random'
import { expect, test } from 'vitest'
import { TestEnv } from './workers.test-env.ts'

test.each([
  ['health', false, 405, 'GET'],
  ['instagram', false, 405, 'GET, POST'],
  ['console', true, 405, 'GET, POST'],
  ['conversations', true, 405, 'GET'],
  ['conversations', false, 404, null],
  ['sandbox', true, 405, 'GET, POST'],
  ['console', false, 404, null],
  ['sandbox', false, 404, null],
  ['test-tenants/invalid/drain', true, 404, null],
  ['unknown', true, 404, null],
] as const)('HEAD /api/%s with console access %s returns %i', async (path, consoleAllowed, status, allow) => {
  const env = new TestEnv()

  if (consoleAllowed) env.setupHost({ host: 'example.org' })
  await env.request({ path: `/api/${path}`, method: 'HEAD' })

  expect(env.getStatus()).toBe(status)
  expect(env.getAllow()).toBe(allow)
})

test('edge routes reject unsupported methods and disabled webhooks before opening a database', async () => {
  const env = new TestEnv()

  await env.request({ path: '/api/health', method: 'POST' })
  expect(env.getStatus()).toBe(405)
  expect(env.getAllow()).toBe('GET')
  for (const path of ['/api/instagram', '/api/console']) {
    await env.request({ path, method: 'POST' })
    expect(env.getStatus()).toBe(404)
  }
  expect(env.getDispatches()).toHaveLength(0)
})

test('only the configured console host and its migration alias can access console routes', async () => {
  const env = new TestEnv()
  env.setupHost({ host: 'blotato.lgabriellp.com', alias: 'bloatato.lgabriellp.com' })
  for (const host of ['blotato.lgabriellp.com', 'bloatato.lgabriellp.com']) {
    await env.request({ path: '/api/console', host, method: 'HEAD' })
    expect(env.getStatus()).toBe(405)
    expect(env.getAllow()).toBe('GET, POST')
  }
  await env.request({ path: '/api/console', host: 'other.lgabriellp.com', method: 'HEAD' })
  expect(env.getStatus()).toBe(404)
})

test('Only the configured hostname reaches the console and the API rejects unscoped job dispatch', async () => {
  const env = new TestEnv()

  await env.setupDatabase()
  const host = 'console.example.org'
  const request = {
    host,
    path: '/api/console',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'tenant', name: 'Shop', handle: random.username() }),
  }
  await env.request(request)
  expect(env.getStatus()).toBe(404)
  env.setupHost({ host })
  await env.request({ path: request.path })
  expect(env.getStatus()).toBe(404)
  await env.request({ path: '/drain', method: 'POST' })
  expect(env.getStatus()).toBe(404)
  expect(env.getConnections()).toHaveLength(0)
  await env.request(request)
  expect(env.getStatus()).toBe(200)
  expect(env.getConnections()).toContainEqual([env.getDbConnection()])
  expect(env.getCloseCount()).toBe(1)
})

test('the edge isolates test profiles from Instagram', async () => {
  const env = new TestEnv()
  const tenantId = random.id()
  const accountId = random.accountId()
  await env.setupDatabase()
  await env.setupTestProfile({ tenantId, accountId })
  await env.sendSignedCommentWebhook({ accountId, secret: random.token(), verifyToken: random.token() })
  expect(env.getStatus()).toBe(200)
  expect(await env.getPendingJobs({ tenantId })).toBe(0)
  expect(env.getBackgroundTasks()).toBe(0)
})

test('the edge only forwards authorized, scoped test drains', async () => {
  const env = new TestEnv()
  const host = 'console.example.org'
  const tenantId = random.id()
  const token = random.token()
  const response = Response.json({ tenant_id: tenantId, pending: 1 }, { status: 202 })
  const request = {
    path: `/api/test-tenants/${tenantId}/drain`,
    host,
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  }
  env.setupHost({ host })
  await env.request(request)
  expect(env.getStatus()).toBe(404)
  env.setupDrain({ token, response })
  await env.request({ ...request, host: 'example.org' })
  expect(env.getStatus()).toBe(404)
  await env.request({ ...request, path: '/api/test-tenants/no-id/drain' })
  expect(env.getStatus()).toBe(404)
  await env.request({ ...request, method: 'GET', headers: {} })
  expect(env.getStatus()).toBe(405)
  for (const authorization of ['', `Bearer ${random.token()}`]) {
    await env.request({ ...request, headers: { authorization } })
    expect(env.getStatus()).toBe(401)
  }
  expect(env.getDispatches()).toHaveLength(0)
  await env.request(request)
  expect(env.getResponse()).toBe(response)
  expect(env.getDispatches()).toEqual([[`https://internal/test-tenants/${tenantId}/drain`, { method: 'POST' }]])
})
