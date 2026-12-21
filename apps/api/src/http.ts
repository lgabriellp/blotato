import { Buffer } from 'node:buffer'
import { createHash, timingSafeEqual } from 'node:crypto'
import { InputError } from '@bloatato/contracts'
import { log, type Settings } from '@bloatato/contracts/settings'
import { commit, type Database, readConsole } from '@bloatato/database'
import { publish } from '@bloatato/database/queue'
import { instagramEvents } from '@bloatato/instagram'
import { sql } from 'kysely'
import { z } from 'zod'

export function handleTestDrain(
  path: string,
  method: string | undefined,
  headers: Headers,
  env: Settings,
  drain: (tenant_id: string) => Promise<Response>,
) {
  const tenant = z.uuid().safeParse(/^\/api\/test-tenants\/([^/]+)\/drain$/.exec(path)?.[1])
  const hash = env.SMOKE_TOKEN_HASH
  if (!tenant.success || !hash || !/^[0-9a-f]{64}$/i.test(hash)) return new Response(null, { status: 404 })
  if (method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
  const token = /^Bearer ([^\s,]+)$/i.exec(headers.get('authorization') ?? '')?.[1]
  if (!token || !timingSafeEqual(createHash('sha256').update(token).digest(), Buffer.from(hash, 'hex')))
    return new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } })
  return drain(tenant.data)
}

export async function handleConsoleRequest(request: Request, db: Database) {
  if (request.method === 'GET')
    return Response.json(await readConsole(db), { headers: { 'Cache-Control': 'no-store' } })
  if (request.method !== 'POST') return new Response(null, { status: 405 })
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json')
    return Response.json({ error: 'Expected JSON.' }, { status: 415 })
  try {
    return Response.json(await commit(db, await request.json()))
  } catch (error) {
    if (error instanceof InputError || error instanceof SyntaxError)
      return Response.json({ error: error.message }, { status: 400 })
    throw error
  }
}

export async function health(get: () => Promise<Database>) {
  let ready = false
  try {
    const { rows } = await sql<{ ready: boolean }>`select to_regclass('public.dead_letters') is not null
 and (select count(*) from pgmq.meta where queue_name in ('inbox','outbox'))=2 as ready`.execute(await get())
    ready = rows[0].ready
  } catch {
    log('health.unavailable')
  }
  return Response.json(
    { status: ready ? 'ok' : 'unavailable' },
    { status: ready ? 200 : 503, headers: { 'Cache-Control': 'no-store' } },
  )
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

export async function webhook(request: Request, env: Settings, get: () => Promise<Database>, wake: () => void) {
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
  if (request.method !== 'POST') return new Response(null, { status: 405 })
  const raw = await request.arrayBuffer()
  if (!(await verify(raw, request.headers.get('x-hub-signature-256'), env.INSTAGRAM_APP_SECRET)))
    return new Response(null, { status: 403 })
  let events: ReturnType<typeof instagramEvents>
  try {
    events = instagramEvents(JSON.parse(new TextDecoder().decode(raw)))
  } catch {
    return new Response(null, { status: 400 })
  }
  if (!events.length) return new Response('OK')
  const db = await get()
  const count = await db.transaction().execute(async (trx) => {
    const profiles = await trx
      .selectFrom('tenants')
      .select(['tenant_id', 'instagram_account_id'])
      .where('test', '=', false)
      .where('instagram_account_id', 'in', [...new Set(events.map((e) => e.accountId))])
      .execute()
    const ids = new Map(profiles.map((t) => [t.instagram_account_id, t.tenant_id]))
    let accepted = 0
    for (const event of events) {
      const tenant_id = ids.get(event.accountId)
      if (!tenant_id) continue
      // Preserve ownership if a queue delay outlasts this conversation.
      const active = await trx
        .selectFrom('executions')
        .select('id')
        .where('tenant_id', '=', tenant_id)
        .where('contact_id', '=', event.contactId)
        .where('finished_at', 'is', null)
        .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', sql<Date>`statement_timestamp()`)]))
        .executeTakeFirst()
      await publish(trx, 'inbox', { tenant_id, event, active_id: active?.id })
      accepted++
    }
    return accepted
  })
  log('webhook.enqueued', { count })
  if (count) wake()
  return new Response('OK')
}
