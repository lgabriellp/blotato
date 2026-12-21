import { Buffer } from 'node:buffer'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { InputError, type SandboxMessage, sandboxMessage } from '@bloatato/contracts'
import { log, type Settings } from '@bloatato/contracts/settings'
import { commit, type Database, readConsole } from '@bloatato/database'
import { enqueueEvents, queuesReady } from '@bloatato/database/queue'
import {
  enqueueTest,
  prepareTest,
  sandboxAccount,
  sandboxTenant,
  testHistory,
  testResult,
} from '@bloatato/database/sandbox'
import { instagramEvents } from '@bloatato/instagram'
import { Hono } from 'hono'
import { z } from 'zod'

export type WithDatabase = <T>(run: (db: Database) => Promise<T>) => Promise<T>
type Bindings = {
  settings: Settings
  withDatabase: WithDatabase
  withConsole: WithDatabase
  consoleAllowed: boolean
  drain: (tenantId: string) => Promise<Response>
  wake: () => void
}

export const api = new Hono<{ Bindings: Bindings }>().basePath('/api')
api.notFound((c) => c.body(null, 404))
api.onError((_error, c) => {
  log('api.request_failed')
  return c.body(null, 500)
})

api.on('ALL', ['/console', '/sandbox', '/test-tenants/:id/drain'], (c, next) => {
  if (c.env.consoleAllowed) return next()
  return c.notFound()
})

api.all('/test-tenants/:id/drain', (c) => {
  const tenant = z.uuid().safeParse(c.req.param('id'))
  const hash = c.env.settings.SMOKE_TOKEN_HASH
  if (!tenant.success || !hash || !/^[0-9a-f]{64}$/i.test(hash)) return c.notFound()
  if (c.req.method !== 'POST') return c.body(null, 405, { Allow: 'POST' })
  const token = /^Bearer ([^\s,]+)$/i.exec(c.req.header('authorization') ?? '')?.[1]
  if (!token || !timingSafeEqual(createHash('sha256').update(token).digest(), Buffer.from(hash, 'hex')))
    return c.body(null, 401, { 'WWW-Authenticate': 'Bearer' })
  return c.env.drain(tenant.data)
})

api.all('/health', (c) => {
  if (c.req.method === 'GET') return health(c.env.withDatabase)
  return c.body(null, 405, { Allow: 'GET' })
})

api.on('ALL', ['/console', '/sandbox', '/instagram'], (c, next) => {
  if (c.req.method === 'GET' || c.req.method === 'POST') return next()
  return c.body(null, 405, { Allow: 'GET, POST' })
})
api.all('/instagram', (c) => webhook(c.req.raw, c.env.settings, c.env.withDatabase, c.env.wake))

api.get('/sandbox', async (c) => {
  const query = z
    .object({ tenant_id: z.guid(), session_id: z.uuid().optional(), conversation_id: z.uuid().optional() })
    .safeParse(c.req.query())
  if (!query.success) return c.body(null, 400)
  const { tenant_id, session_id, conversation_id } = query.data
  return c.json(await c.env.withConsole((db) => testHistory(db, tenant_id, session_id, conversation_id)), 200, {
    'Cache-Control': 'no-store',
  })
})

function testPayload({ session_id, event_id, type, text }: SandboxMessage) {
  const id = sandboxAccount
  const from = { id: session_id }
  if (type === 'comment.received')
    return { id, changes: [{ field: 'comments', value: { id: event_id, from, media: { id: 'sandbox-post' }, text } }] }
  return {
    id,
    messaging: [{ sender: from, recipient: { id }, timestamp: Date.now(), message: { mid: event_id, text } }],
  }
}

api.post('/sandbox', async (c) => {
  if (c.req.header('content-type')?.split(';')[0] !== 'application/json') return c.body(null, 415)
  const parsed = sandboxMessage.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'Check the test message and try again.' }, 400)
  const message = parsed.data
  try {
    await c.env.withConsole((db) => prepareTest(db, message))
    // Exercise the signed webhook handler with a one-use key and a test-only queue destination.
    const secret = crypto.randomUUID()
    const body = JSON.stringify({ object: 'instagram', entry: [testPayload(message)] })
    const signature = createHmac('sha256', secret).update(body).digest('hex')
    const request = new Request(new URL('/api/instagram', c.req.url), {
      method: 'POST',
      body,
      headers: { 'X-Hub-Signature-256': `sha256=${signature}` },
    })
    const accepted = await webhook(
      request,
      { INSTAGRAM_APP_SECRET: secret, INSTAGRAM_VERIFY_TOKEN: secret },
      c.env.withDatabase,
      () => {},
      enqueueTest,
    )
    if (!accepted.ok) return c.body(null, 502)
    const drained = await c.env.drain(sandboxTenant)
    if (!drained.ok) return c.body(null, 503)
    const result = await c.env.withConsole(async (db) => {
      const outcome = await testResult(db, message)
      if (!outcome) return
      const [test] = await testHistory(db, message.tenant_id, message.session_id)
      return { ...outcome, test }
    })
    if (!result) return c.json({ error: 'Your test is still processing. Try again.' }, 503)
    return c.json(result)
  } catch (error) {
    if (error instanceof InputError) return c.json({ error: error.message }, 400)
    throw error
  }
})

api.get('/console', async (c) => {
  return c.json(await c.env.withConsole(readConsole), 200, { 'Cache-Control': 'no-store' })
})
api.post('/console', async (c) => {
  if (c.req.header('content-type')?.split(';')[0] !== 'application/json')
    return c.json({ error: 'Expected JSON.' }, 415)
  try {
    const change = await c.req.json()
    return c.json(await c.env.withConsole((db) => commit(db, change)))
  } catch (error) {
    if (error instanceof InputError || error instanceof SyntaxError) return c.json({ error: error.message }, 400)
    throw error
  }
})

export async function health(withDatabase: WithDatabase) {
  async function ready() {
    try {
      return await withDatabase(queuesReady)
    } catch {
      log('health.unavailable')
      return false
    }
  }
  const headers = { 'Cache-Control': 'no-store' }
  if (await ready()) return Response.json({ status: 'ok' }, { headers })
  return Response.json({ status: 'unavailable' }, { status: 503, headers })
}

const encoder = new TextEncoder()
async function verify(body: ArrayBuffer, signature: string | null, secret: string) {
  if (!signature || !/^sha256=[0-9a-f]{64}$/i.test(signature)) return false
  const bytes = Uint8Array.from(signature.slice(7).match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'verify',
  ])
  return crypto.subtle.verify('HMAC', key, bytes, body)
}

function parseEvents(raw: ArrayBuffer) {
  try {
    return instagramEvents(JSON.parse(new TextDecoder().decode(raw)))
  } catch {
    return null
  }
}

export async function webhook(
  request: Request,
  env: Settings,
  withDatabase: WithDatabase,
  wake: () => void,
  enqueue = enqueueEvents,
) {
  // Without both Meta secrets the integration is off: the endpoint does not exist.
  if (!env.INSTAGRAM_VERIFY_TOKEN || !env.INSTAGRAM_APP_SECRET) {
    log('instagram.disabled')
    return new Response(null, { status: 404 })
  }
  if (request.method === 'GET') {
    const params = new URL(request.url).searchParams
    const challenge = params.get('hub.challenge')
    if (
      challenge &&
      params.get('hub.mode') === 'subscribe' &&
      params.get('hub.verify_token') === env.INSTAGRAM_VERIFY_TOKEN
    )
      return new Response(challenge)
    return new Response(null, { status: 403 })
  }
  const raw = await request.arrayBuffer()
  if (!(await verify(raw, request.headers.get('x-hub-signature-256'), env.INSTAGRAM_APP_SECRET)))
    return new Response(null, { status: 403 })
  const events = parseEvents(raw)
  if (!events) return new Response(null, { status: 400 })
  if (!events.length) return new Response('OK')
  const count = await withDatabase((db) => enqueue(db, events))
  log('webhook.enqueued', { count })
  if (count) wake()
  return new Response('OK')
}
