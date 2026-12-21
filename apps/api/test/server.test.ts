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
  const env = new TestEnv()

  await env.postInvalidJson()

  expect(env.getMalformedStatus()).toBe(400)
  expect(env.getDatabaseCalls()).toBe(0)
  expect(env.getInternalStatus()).toBe(500)
  expect(env.getInternalBody()).not.toContain('private internal failure')
})

test('local drain requires a bearer token and processes only the selected test profile', async () => {
  const env = new TestEnv()

  await env.drainProfiles()

  expect(env.getInvalidId()).toBe(404)
  expect(env.getWrongToken()).toBe(401)
  expect(env.getUnauthorizedCalls()).toBe(0)
  expect(env.getLiveStatus()).toBe(404)
  expect(env.getQueuedJobs()).toBe(1)
  expect(env.getDrainResult()).toEqual({ tenant_id: env.getTestId(), pending: 0 })
  expect(env.getPendingLiveJobs()).toBe(1)
})

test('local API preserves signed webhook bytes and wakes the worker on the console database', async () => {
  const env = new TestEnv()

  await env.sendSignedWebhook()

  expect(env.getPrivateDrain()).toBe(404)
  expect(env.getDeleteStatus()).toBe(405)
  expect(env.getHeadStatus()).toBe(405)
  expect(env.getMalformedBodyStatus()).toBe(400)
  expect(env.getAllowedMethods()).toBe('GET')
  expect(env.getHealth()).toEqual({ status: 'ok' })
  expect(env.getConsole()).toMatchObject({ tenants: [{ tenant_id: env.getTenantId() }] })
  expect(env.getChallenge()).toBe('123')
  expect(env.getTamperedStatus()).toBe(403)
  expect(env.getSignedStatus()).toBe(200)
  expect(env.getInteractions()).toMatchObject([{ event_id: 'comment' }])
})

class TestEnv {
  private postInvalidJsonResult!: Awaited<ReturnType<typeof postInvalidJson>>
  async postInvalidJson() {
    this.postInvalidJsonResult = await postInvalidJson()
  }
  getMalformedStatus = () => this.postInvalidJsonResult.malformedStatus
  getDatabaseCalls = () => this.postInvalidJsonResult.databaseCalls
  getInternalStatus = () => this.postInvalidJsonResult.internalStatus
  getInternalBody = () => this.postInvalidJsonResult.internalBody

  private drainProfilesResult!: Awaited<ReturnType<typeof drainProfiles>>
  async drainProfiles() {
    this.drainProfilesResult = await drainProfiles()
  }
  getTestId = () => this.drainProfilesResult.testId
  getInvalidId = () => this.drainProfilesResult.invalidId
  getWrongToken = () => this.drainProfilesResult.wrongToken
  getUnauthorizedCalls = () => this.drainProfilesResult.unauthorizedCalls
  getLiveStatus = () => this.drainProfilesResult.liveStatus
  getQueuedJobs = () => this.drainProfilesResult.queuedJobs
  getDrainResult = () => this.drainProfilesResult.drainResult
  getPendingLiveJobs = () => this.drainProfilesResult.pendingLiveJobs

  private sendSignedWebhookResult!: Awaited<ReturnType<typeof sendSignedWebhook>>
  async sendSignedWebhook() {
    this.sendSignedWebhookResult = await sendSignedWebhook()
  }
  getTenantId = () => this.sendSignedWebhookResult.tenantId
  getPrivateDrain = () => this.sendSignedWebhookResult.privateDrain
  getDeleteStatus = () => this.sendSignedWebhookResult.deleteStatus
  getHeadStatus = () => this.sendSignedWebhookResult.headStatus
  getMalformedBodyStatus = () => this.sendSignedWebhookResult.malformedStatus
  getAllowedMethods = () => this.sendSignedWebhookResult.allowedMethods
  getHealth = () => this.sendSignedWebhookResult.health
  getConsole = () => this.sendSignedWebhookResult.console
  getChallenge = () => this.sendSignedWebhookResult.challenge
  getTamperedStatus = () => this.sendSignedWebhookResult.tamperedStatus
  getSignedStatus = () => this.sendSignedWebhookResult.signedStatus
  getInteractions = () => this.sendSignedWebhookResult.interactions
}

async function postInvalidJson() {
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
  const malformedStatus = (await post('{')).status
  const databaseCalls = get.mock.calls.length
  const response = await post('{}')
  const internalStatus = response.status
  const internalBody = await response.text()

  return { malformedStatus, databaseCalls, internalStatus, internalBody }
}

async function drainProfiles() {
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
    const invalidId = (await drain('invalid')).status
    const wrongToken = (await drain(testId, 'wrong')).status
    const unauthorizedCalls = get.mock.calls.length
    const liveStatus = (await drain(liveId)).status
    const queuedJobs = await pendingJobs(db, testId)
    const drainResult = await (await drain(testId)).json()
    const pendingLiveJobs = await pendingJobs(db, liveId)

    return { testId, invalidId, wrongToken, unauthorizedCalls, liveStatus, queuedJobs, drainResult, pendingLiveJobs }
  } finally {
    await db.destroy()
  }
}

async function sendSignedWebhook() {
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
    const privateDrain = (await request('/drain', 'POST')).status
    const deleteStatus = (await request('/api/console', 'DELETE')).status
    const headStatus = (await request('/api/console', 'HEAD')).status
    const malformedStatus = (await request('/api/console', 'POST', '{')).status
    const allowedMethods = (await request('/api/health', 'POST')).headers.get('allow')
    const observedHealth = await (await request('/api/health')).json()
    const profile = { type: 'tenant', name: 'North', handle: `north_${crypto.randomUUID().slice(0, 8)}` }
    const { tenant_id } = await (await request('/api/console', 'POST', JSON.stringify(profile))).json()
    const observedConsole = await (await request('/api/console')).json()
    const account = `account-${tenant_id}`
    await linkInstagramAccount(db, tenant_id, account)
    const challenge = await request('/api/instagram?hub.mode=subscribe&hub.verify_token=test-token&hub.challenge=123')
    const observedChallenge = await challenge.text()
    const value = { id: 'comment', from: { id: 'mia' }, media: { id: 'post' }, text: 'pricing ☕' }
    const body = JSON.stringify(
      { object: 'instagram', entry: [{ id: account, changes: [{ field: 'comments', value }] }] },
      null,
      2,
    )
    const signature = `sha256=${createHmac('sha256', env.INSTAGRAM_APP_SECRET).update(body).digest('hex')}`
    const tamperedStatus = (await request('/api/instagram', 'POST', `${body} `, signature)).status
    const signedStatus = (await request('/api/instagram', 'POST', body, signature)).status
    const observedInteractions = await vi.waitUntil(async () => {
      const rows = await interactions(db, tenant_id)
      if (rows.length) return rows
    })

    return {
      tenantId: tenant_id,
      privateDrain,
      deleteStatus,
      headStatus,
      malformedStatus,
      allowedMethods,
      health: observedHealth,
      console: observedConsole,
      challenge: observedChallenge,
      tamperedStatus,
      signedStatus,
      interactions: observedInteractions,
    }
  } finally {
    server.close()
    await db.destroy()
  }
}
