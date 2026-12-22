import { log } from '@bloatato/contracts/settings'
import { enqueueEvents } from '@bloatato/database/queue'
import type { WithDatabase } from './http.ts'
import { parseEvents } from './request.ts'

const encoder = new TextEncoder()
async function verify(body: ArrayBuffer, signature: string | null, secret: string) {
  if (!signature || !/^sha256=[0-9a-f]{64}$/i.test(signature)) return false
  const bytes = Uint8Array.from(signature.slice(7).match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'verify',
  ])
  return crypto.subtle.verify('HMAC', key, bytes, body)
}

export async function receiveWebhook(
  request: Request,
  appSecret: string,
  withDatabase: WithDatabase,
  wake: () => void,
  enqueue = enqueueEvents,
) {
  const raw = await request.arrayBuffer()
  if (!(await verify(raw, request.headers.get('x-hub-signature-256'), appSecret)))
    return new Response(null, { status: 403 })
  const events = parseEvents(raw)
  if (!events) return new Response(null, { status: 400 })
  if (!events.length) return new Response('OK')
  const count = await withDatabase((db) => enqueue(db, events))
  log('webhook.enqueued', { count })
  if (count) wake()
  return new Response('OK')
}
