import { Buffer } from 'node:buffer'
import { createHash, timingSafeEqual } from 'node:crypto'
import { InputError } from '@bloatato/contracts'
import { log, type Settings } from '@bloatato/contracts/settings'
import { commit, type Database, readConsole } from '@bloatato/database'
import { enqueueEvents, queuesReady } from '@bloatato/database/queue'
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

api.on('ALL', ['/console', '/test-tenants/:id/drain'], (c, next) => {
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

api.on('ALL', ['/console', '/instagram'], (c, next) => {
  if (c.req.method === 'GET' || c.req.method === 'POST') return next()
  return c.body(null, 405, { Allow: 'GET, POST' })
})
api.all('/instagram', (c) => webhook(c.req.raw, c.env.settings, c.env.withDatabase, c.env.wake))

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

export async function webhook(request: Request, env: Settings, withDatabase: WithDatabase, wake: () => void) {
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
  const count = await withDatabase((db) => enqueueEvents(db, events))
  log('webhook.enqueued', { count })
  if (count) wake()
  return new Response('OK')
}
