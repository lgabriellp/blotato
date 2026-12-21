import { createHash, createHmac } from 'node:crypto'
import { seedProfile } from '@bloatato/database/fixtures'
import { openConsole } from '@bloatato/database/local'
import { connect } from '@bloatato/database/postgres'
import { pendingJobs } from '@bloatato/database/queue'
import { expect, test, vi } from 'vitest'
import api from '../src/edge.ts'

vi.mock('@bloatato/database/postgres', () => ({ connect: vi.fn() }))

const connections = new Map<string, Awaited<ReturnType<typeof openConsole>>>()
vi.mocked(connect).mockImplementation((url) => {
  const db = connections.get(url)
  if (!db) throw new Error('Unexpected database connection')
  return db
})

test.each([
  ['health', false, 405, 'GET'],
  ['instagram', false, 405, 'GET, POST'],
  ['console', true, 405, 'GET, POST'],
  ['sandbox', true, 405, 'GET, POST'],
  ['console', false, 404, null],
  ['sandbox', false, 404, null],
  ['test-tenants/invalid/drain', true, 404, null],
  ['unknown', true, 404, null],
] as const)('HEAD /api/%s with console access %s returns %i', async (path, consoleAllowed, status, allow) => {
  const env = new TestEnv()

  await env.head({ path, consoleAllowed })

  expect(env.getHeadStatus()).toBe(status)
  expect(env.getHeadAllow()).toBe(allow)
})

test('edge routes reject unsupported methods and disabled webhooks before opening a database', async () => {
  const env = new TestEnv()

  await env.postToDisabledRoutes()

  expect(env.getHealthStatus()).toBe(405)
  expect(env.getHealthMethods()).toBe('GET')
  expect(env.getWebhookStatus()).toBe(404)
  expect(env.getConsoleStatus()).toBe(404)
  expect(env.getDispatchCount()).toBe(0)
})

test('Only the configured hostname reaches the console and the API rejects unscoped job dispatch', async () => {
  const env = new TestEnv()

  await env.routeConsoleRequests()

  expect(env.getUnconfiguredStatus()).toBe(404)
  expect(env.getWrongHostStatus()).toBe(404)
  expect(env.getDrainStatus()).toBe(404)
  expect(env.getUnauthorizedConnections()).toHaveLength(0)
  expect(env.getAllowedStatus()).toBe(200)
  expect(env.getAuthorizedConnections()).toContainEqual([env.getDbConnection()])
  expect(env.getCloseCount()).toBe(1)
})

test('the edge isolates test profiles from Instagram and only forwards authorized, scoped drains', async () => {
  const env = new TestEnv()

  await env.dispatchTestDrain()

  expect(env.getSignedWebhookStatus()).toBe(200)
  expect(env.getPendingJobs()).toBe(0)
  expect(env.getBackgroundTasks()).toBe(0)
  expect(env.getDisabledStatus()).toBe(404)
  expect(env.getWrongDrainHost()).toBe(404)
  expect(env.getInvalidId()).toBe(404)
  expect(env.getDrainReadStatus()).toBe(405)
  expect(env.getAnonymousStatus()).toBe(401)
  expect(env.getInvalidToken()).toBe(401)
  expect(env.getUnauthorizedCalls()).toBe(0)
  expect(env.getForwardedResponse()).toBe(env.getResponse())
  expect(env.getDispatches()).toEqual([
    [`https://internal/test-tenants/${env.getTenantId()}/drain`, { method: 'POST' }],
  ])
})

class TestEnv {
  private headResponse!: Response
  async head({ path, consoleAllowed }: { path: string; consoleAllowed: boolean }) {
    const env = { JOBS: { fetch: vi.fn() }, CONSOLE_HOST: '' }
    if (consoleAllowed) env.CONSOLE_HOST = 'example.org'
    const request = new Request(`https://example.org/api/${path}`, { method: 'HEAD' })
    this.headResponse = await api.fetch(request, env, { waitUntil: vi.fn() })
  }
  getHeadStatus = () => this.headResponse.status
  getHeadAllow = () => this.headResponse.headers.get('Allow')

  private postToDisabledRoutesResult!: Awaited<ReturnType<typeof postToDisabledRoutes>>
  async postToDisabledRoutes() {
    this.postToDisabledRoutesResult = await postToDisabledRoutes()
  }
  getHealthStatus = () => this.postToDisabledRoutesResult.healthStatus
  getHealthMethods = () => this.postToDisabledRoutesResult.healthMethods
  getWebhookStatus = () => this.postToDisabledRoutesResult.webhookStatus
  getConsoleStatus = () => this.postToDisabledRoutesResult.consoleStatus
  getDispatchCount = () => this.postToDisabledRoutesResult.dispatchCount

  private routeConsoleRequestsResult!: Awaited<ReturnType<typeof routeConsoleRequests>>
  async routeConsoleRequests() {
    this.routeConsoleRequestsResult = await routeConsoleRequests()
  }
  getDbConnection = () => this.routeConsoleRequestsResult.dbConnection
  getUnconfiguredStatus = () => this.routeConsoleRequestsResult.unconfiguredStatus
  getWrongHostStatus = () => this.routeConsoleRequestsResult.wrongHostStatus
  getDrainStatus = () => this.routeConsoleRequestsResult.drainStatus
  getUnauthorizedConnections = () => this.routeConsoleRequestsResult.unauthorizedConnections
  getAllowedStatus = () => this.routeConsoleRequestsResult.allowedStatus
  getAuthorizedConnections = () => this.routeConsoleRequestsResult.authorizedConnections
  getCloseCount = () => this.routeConsoleRequestsResult.closeCount

  private dispatchTestDrainResult!: Awaited<ReturnType<typeof dispatchTestDrain>>
  async dispatchTestDrain() {
    this.dispatchTestDrainResult = await dispatchTestDrain()
  }
  getTenantId = () => this.dispatchTestDrainResult.tenantId
  getResponse = () => this.dispatchTestDrainResult.response
  getSignedWebhookStatus = () => this.dispatchTestDrainResult.webhookStatus
  getPendingJobs = () => this.dispatchTestDrainResult.pendingJobs
  getBackgroundTasks = () => this.dispatchTestDrainResult.backgroundTasks
  getDisabledStatus = () => this.dispatchTestDrainResult.disabledStatus
  getWrongDrainHost = () => this.dispatchTestDrainResult.wrongHostStatus
  getInvalidId = () => this.dispatchTestDrainResult.invalidId
  getDrainReadStatus = () => this.dispatchTestDrainResult.getStatus
  getAnonymousStatus = () => this.dispatchTestDrainResult.anonymousStatus
  getInvalidToken = () => this.dispatchTestDrainResult.invalidToken
  getUnauthorizedCalls = () => this.dispatchTestDrainResult.unauthorizedCalls
  getForwardedResponse = () => this.dispatchTestDrainResult.forwardedResponse
  getDispatches = () => this.dispatchTestDrainResult.dispatches
}

async function openTestConnection() {
  const connectionString = crypto.randomUUID()
  const db = await openConsole()
  const destroy = db.destroy.bind(db)
  const close = vi.spyOn(db, 'destroy').mockResolvedValue()
  connections.set(connectionString, db)
  return {
    DB: { connectionString },
    db,
    close,
    destroy: () => {
      connections.delete(connectionString)
      return destroy()
    },
  }
}

async function postToDisabledRoutes() {
  const env = { JOBS: { fetch: vi.fn() } }
  const ctx = { waitUntil: vi.fn() }
  const post = (path: string) => api.fetch(new Request(`https://example.org/api/${path}`, { method: 'POST' }), env, ctx)
  const health = await post('health')
  const healthStatus = health.status
  const healthMethods = health.headers.get('Allow')
  const webhookStatus = (await post('instagram')).status
  const consoleStatus = (await post('console')).status
  const dispatchCount = env.JOBS.fetch.mock.calls.length

  return { healthStatus, healthMethods, webhookStatus, consoleStatus, dispatchCount }
}

async function routeConsoleRequests() {
  const { DB, close, destroy } = await openTestConnection()
  const dbConnection = DB.connectionString
  const env = { CONSOLE_DB: DB, JOBS: { fetch: vi.fn() }, CONSOLE_HOST: 'console.example.org' }
  const ctx = { waitUntil: vi.fn() }
  const request = new Request('https://console.example.org/api/console', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'tenant', name: 'Shop', handle: `shop_${crypto.randomUUID().slice(0, 8)}` }),
  })
  try {
    const unconfiguredStatus = (await api.fetch(request, { ...env, CONSOLE_HOST: undefined }, ctx)).status
    const wrongHostStatus = (await api.fetch(new Request('https://example.org/api/console'), env, ctx)).status
    const drainStatus = (await api.fetch(new Request('https://example.org/drain', { method: 'POST' }), env, ctx)).status
    const unauthorizedConnections = vi.mocked(connect).mock.calls.filter(([url]) => url === DB.connectionString)
    const allowedStatus = (await api.fetch(request, env, ctx)).status
    const authorizedConnections = vi.mocked(connect).mock.calls.filter(([url]) => url === DB.connectionString)
    const closeCount = close.mock.calls.length

    return {
      dbConnection,
      unconfiguredStatus,
      wrongHostStatus,
      drainStatus,
      unauthorizedConnections,
      allowedStatus,
      authorizedConnections,
      closeCount,
    }
  } finally {
    await destroy()
  }
}

async function dispatchTestDrain() {
  const { DB, db, destroy } = await openTestConnection()
  const tenant_id = crypto.randomUUID()
  const account = `ig_${tenant_id}`
  const token = crypto.randomUUID()
  const response = Response.json({ tenant_id, pending: 1 }, { status: 202 })
  const env = {
    DB,
    JOBS: { fetch: vi.fn().mockResolvedValue(response) },
    CONSOLE_HOST: 'console.example.org',
    INSTAGRAM_APP_SECRET: 'test-secret',
    INSTAGRAM_VERIFY_TOKEN: 'test-token',
    SMOKE_TOKEN_HASH: createHash('sha256').update(token).digest('hex'),
  }
  const ctx = { waitUntil: vi.fn() }
  const path = `/api/test-tenants/${tenant_id}/drain`
  function request(url = path, authorization = `Bearer ${token}`, method = 'POST') {
    return new Request(new URL(url, 'https://console.example.org'), { method, headers: { authorization } })
  }
  try {
    await seedProfile(db, tenant_id, account, true)
    const value = { id: 'comment', from: { id: 'mia' }, media: { id: 'post' }, text: 'pricing' }
    const body = JSON.stringify({
      object: 'instagram',
      entry: [{ id: account, changes: [{ field: 'comments', value }] }],
    })
    const signature = createHmac('sha256', env.INSTAGRAM_APP_SECRET).update(body).digest('hex')
    const webhook = new Request('https://example.org/api/instagram', {
      method: 'POST',
      headers: { 'X-Hub-Signature-256': `sha256=${signature}` },
      body,
    })
    const webhookStatus = (await api.fetch(webhook, env, ctx)).status
    const observedPendingJobs = await pendingJobs(db, tenant_id)
    const backgroundTasks = ctx.waitUntil.mock.calls.length
    const disabledStatus = (await api.fetch(request(), { ...env, SMOKE_TOKEN_HASH: undefined }, ctx)).status
    const wrongHostStatus = (await api.fetch(request(`https://example.org${path}`), env, ctx)).status
    const invalidId = (await api.fetch(request('/api/test-tenants/no-id/drain'), env, ctx)).status
    const getStatus = (await api.fetch(request(path, '', 'GET'), env, ctx)).status
    const anonymousStatus = (await api.fetch(request(path, ''), env, ctx)).status
    const invalidToken = (await api.fetch(request(path, 'Bearer wrong'), env, ctx)).status
    const unauthorizedCalls = env.JOBS.fetch.mock.calls.length
    const forwardedResponse = await api.fetch(request(), env, ctx)
    const dispatches = env.JOBS.fetch.mock.calls

    return {
      tenantId: tenant_id,
      response,
      webhookStatus,
      pendingJobs: observedPendingJobs,
      backgroundTasks,
      disabledStatus,
      wrongHostStatus,
      invalidId,
      getStatus,
      anonymousStatus,
      invalidToken,
      unauthorizedCalls,
      forwardedResponse,
      dispatches,
    }
  } finally {
    await destroy()
  }
}
