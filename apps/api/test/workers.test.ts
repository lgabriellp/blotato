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

test('edge routes reject unsupported methods and disabled webhooks before opening a database', async () => {
  const env = { JOBS: { fetch: vi.fn() } }
  const ctx = { waitUntil: vi.fn() }
  const post = (path: string) => api.fetch(new Request(`https://example.org/api/${path}`, { method: 'POST' }), env, ctx)
  const health = await post('health')
  expect(health.status).toBe(405)
  expect(health.headers.get('Allow')).toBe('GET')
  expect((await post('instagram')).status).toBe(404)
  expect((await post('console')).status).toBe(404)
  expect(env.JOBS.fetch).not.toHaveBeenCalled()
})

test('Only the configured hostname reaches the console and the API rejects unscoped job dispatch', async () => {
  const { DB, close, destroy } = await openTestConnection()
  const env = { CONSOLE_DB: DB, JOBS: { fetch: vi.fn() }, CONSOLE_HOST: 'console.example.org' }
  const ctx = { waitUntil: vi.fn() }
  const request = new Request('https://console.example.org/api/console', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'tenant', name: 'Shop', handle: `shop_${crypto.randomUUID().slice(0, 8)}` }),
  })
  try {
    expect((await api.fetch(request, { ...env, CONSOLE_HOST: undefined }, ctx)).status).toBe(404)
    expect((await api.fetch(new Request('https://example.org/api/console'), env, ctx)).status).toBe(404)
    expect((await api.fetch(new Request('https://example.org/drain', { method: 'POST' }), env, ctx)).status).toBe(404)
    expect(connect).not.toHaveBeenCalledWith(DB.connectionString)
    expect((await api.fetch(request, env, ctx)).status).toBe(200)
    expect(connect).toHaveBeenCalledWith(DB.connectionString)
    expect(close).toHaveBeenCalledOnce()
  } finally {
    await destroy()
  }
})

test('the edge isolates test profiles from Instagram and only forwards authorized, scoped drains', async () => {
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
    expect((await api.fetch(webhook, env, ctx)).status).toBe(200)
    expect(await pendingJobs(db, tenant_id)).toBe(0)
    expect(ctx.waitUntil).not.toHaveBeenCalled()
    expect((await api.fetch(request(), { ...env, SMOKE_TOKEN_HASH: undefined }, ctx)).status).toBe(404)
    expect((await api.fetch(request(`https://example.org${path}`), env, ctx)).status).toBe(404)
    expect((await api.fetch(request('/api/test-tenants/no-id/drain'), env, ctx)).status).toBe(404)
    expect((await api.fetch(request(path, '', 'GET'), env, ctx)).status).toBe(405)
    expect((await api.fetch(request(path, ''), env, ctx)).status).toBe(401)
    expect((await api.fetch(request(path, 'Bearer wrong'), env, ctx)).status).toBe(401)
    expect(env.JOBS.fetch).not.toHaveBeenCalled()
    expect(await api.fetch(request(), env, ctx)).toBe(response)
    expect(env.JOBS.fetch).toHaveBeenCalledExactlyOnceWith(`https://internal/test-tenants/${tenant_id}/drain`, {
      method: 'POST',
    })
  } finally {
    await destroy()
  }
})
