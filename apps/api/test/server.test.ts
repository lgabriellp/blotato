import { createHash, createHmac } from 'node:crypto'
import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { openConsole } from '@bloatato/database/local'
import { pendingJobs, publish } from '@bloatato/database/queue'
import { linkInstagramAccount } from '@bloatato/database/runtime'
import { expect, test, vi } from 'vitest'
import { route } from '../src/server.ts'

test('local drain requires a bearer token and processes only the selected test profile', async () => {
  const db = await openConsole()
  const get = vi.fn(async () => db)
  const token = crypto.randomUUID()
  const env = { SMOKE_TOKEN_HASH: createHash('sha256').update(token).digest('hex') }
  const testId = crypto.randomUUID()
  const liveId = crypto.randomUUID()
  function drain(id: string, secret: string = token) {
    const message = new IncomingMessage(new Socket())
    message.url = `/api/test-tenants/${id}/drain`
    message.method = 'POST'
    message.rawHeaders = ['Authorization', `Bearer ${secret}`]
    message.push(null)
    return route(message, get, env)
  }
  try {
    for (const tenant_id of [liveId, testId]) {
      const accountId = `ig_${tenant_id}`
      await db
        .insertInto('tenants')
        .values({
          tenant_id,
          test: tenant_id === testId,
          name: 'Shop',
          handle: `shop_${tenant_id.slice(0, 8)}`,
          instagram_account_id: accountId,
        })
        .execute()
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
  function request(url: string, method = 'GET', body = '', signature = '') {
    const message = new IncomingMessage(new Socket())
    message.url = url
    message.method = method
    message.rawHeaders = ['Content-Type', 'application/json', 'X-Hub-Signature-256', signature]
    const bytes = Buffer.from(body)
    const split = bytes.indexOf('☕') + 1
    message.push(bytes.subarray(0, split))
    message.push(bytes.subarray(split))
    message.push(null)
    return route(message, async () => db, env)
  }
  try {
    expect((await request('/drain', 'POST')).status).toBe(404)
    expect((await request('/api/console', 'DELETE')).status).toBe(405)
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
      expect(
        await db.selectFrom('interactions').select('event_id').where('tenant_id', '=', tenant_id).execute(),
      ).toEqual([{ event_id: 'comment' }])
    })
  } finally {
    await db.destroy()
  }
})
