import { createHash, createHmac } from 'node:crypto'
import { once } from 'node:events'
import { interactions, seedProfile } from '@bloatato/database/fixtures'
import { openConsole } from '@bloatato/database/local'
import { pendingJobs, publish } from '@bloatato/database/queue'
import { linkInstagramAccount } from '@bloatato/database/runtime'
import { serve } from '@hono/node-server'
import { expect, test, vi } from 'vitest'
import { localApi } from '../src/server.ts'

test('malformed JSON is a client error but internal syntax errors reach Hono', async () => {
  const get = vi.fn(async (): Promise<never> => {
    throw new SyntaxError('private internal failure')
  })
  const api = localApi(get)
  function post(body: string) {
    return api(
      new Request('http://localhost/api/console', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      }),
    )
  }
  expect((await post('{')).status).toBe(400)
  expect(get).not.toHaveBeenCalled()
  const response = await post('{}')
  expect(response.status).toBe(500)
  expect(await response.text()).not.toContain('private internal failure')
})

test('local drain requires a bearer token and processes only the selected test profile', async () => {
  const db = await openConsole()
  const get = vi.fn(async () => db)
  const token = crypto.randomUUID()
  const env = { SMOKE_TOKEN_HASH: createHash('sha256').update(token).digest('hex') }
  const testId = crypto.randomUUID()
  const liveId = crypto.randomUUID()
  const api = localApi(get, env)
  function drain(id: string, secret: string = token) {
    return api(
      new Request(`http://localhost/api/test-tenants/${id}/drain`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}` },
      }),
    )
  }
  try {
    for (const tenant_id of [liveId, testId]) {
      const accountId = `ig_${tenant_id}`
      await seedProfile(db, tenant_id, accountId, tenant_id === testId)
      await publish(db, 'inbox', {
        tenant_id,
        event: {
          accountId,
          type: 'comment.received',
          eventId: 'comment',
          mediaId: 'post',
          contactId: 'mia',
          occurredAt: Date.now(),
          text: 'pricing',
        },
      })
    }
    expect((await drain(testId, 'wrong')).status).toBe(401)
    expect(get).not.toHaveBeenCalled()
    expect((await drain(liveId)).status).toBe(404)
    expect(await pendingJobs(db, testId)).toBe(1)
    expect(await (await drain(testId)).json()).toEqual({ tenant_id: testId, pending: 0 })
    expect(await pendingJobs(db, liveId)).toBe(1)
  } finally {
    await db.destroy()
  }
})

test('local API preserves signed webhook bytes and wakes the worker on the console database', async () => {
  const db = await openConsole()
  const env = { INSTAGRAM_APP_SECRET: 'test-secret', INSTAGRAM_VERIFY_TOKEN: 'test-token' }
  const server = serve({
    fetch: localApi(async () => db, env),
    hostname: '127.0.0.1',
    port: 0,
    overrideGlobalObjects: false,
  })
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing API port')
    const { port } = address
    function request(url: string, method = 'GET', body?: string, signature = '') {
      const bytes = Buffer.from(body ?? '')
      const split = bytes.indexOf('☕') + 1
      const init = {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signature },
        body:
          body &&
          new ReadableStream({
            start(controller) {
              if (split) controller.enqueue(bytes.subarray(0, split))
              controller.enqueue(bytes.subarray(split))
              controller.close()
            },
          }),
        duplex: 'half',
      }
      return fetch(`http://127.0.0.1:${port}${url}`, init)
    }
    expect((await request('/drain', 'POST')).status).toBe(404)
    expect((await request('/api/console', 'DELETE')).status).toBe(405)
    expect((await request('/api/console', 'HEAD')).status).toBe(405)
    expect((await request('/api/console', 'POST', '{')).status).toBe(400)
    expect((await request('/api/health', 'POST')).headers.get('allow')).toBe('GET')
    expect(await (await request('/api/health')).json()).toEqual({ status: 'ok' })
    const profile = { type: 'tenant', name: 'North', handle: `north_${crypto.randomUUID().slice(0, 8)}` }
    const { tenant_id } = await (await request('/api/console', 'POST', JSON.stringify(profile))).json()
    expect(await (await request('/api/console')).json()).toMatchObject({ tenants: [{ tenant_id }] })
    const account = `account-${tenant_id}`
    await linkInstagramAccount(db, tenant_id, account)
    const challenge = await request('/api/instagram?hub.mode=subscribe&hub.verify_token=test-token&hub.challenge=123')
    expect(await challenge.text()).toBe('123')
    const value = { id: 'comment', from: { id: 'mia' }, media: { id: 'post' }, text: 'pricing ☕' }
    const body = JSON.stringify(
      { object: 'instagram', entry: [{ id: account, changes: [{ field: 'comments', value }] }] },
      null,
      2,
    )
    const signature = `sha256=${createHmac('sha256', env.INSTAGRAM_APP_SECRET).update(body).digest('hex')}`
    expect((await request('/api/instagram', 'POST', `${body} `, signature)).status).toBe(403)
    expect((await request('/api/instagram', 'POST', body, signature)).status).toBe(200)
    await vi.waitFor(async () => {
      expect(await interactions(db, tenant_id)).toMatchObject([{ event_id: 'comment' }])
    })
  } finally {
    server.close()
    await db.destroy()
  }
})
