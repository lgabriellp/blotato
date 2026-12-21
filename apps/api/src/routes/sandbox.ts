import { createHmac } from 'node:crypto'
import { type SandboxMessage, sandboxHistoryQuery, sandboxMessage } from '@bloatato/contracts'
import {
  enqueueTest,
  prepareTest,
  sandboxAccount,
  sandboxTenant,
  testHistory,
  testResult,
} from '@bloatato/database/sandbox'
import { Hono } from 'hono'
import type { ApiEnv } from '../http.ts'
import { consoleOnly, readWrite } from '../middleware.ts'
import { readJson } from '../request.ts'
import { receiveWebhook } from '../webhook.ts'

export const sandboxRoutes = new Hono<ApiEnv>()
sandboxRoutes.use('/', consoleOnly, readWrite)
sandboxRoutes.get('/', async (c) => {
  const query = sandboxHistoryQuery.safeParse(c.req.query())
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

sandboxRoutes.post('/', async (c) => {
  if (c.req.header('content-type')?.split(';')[0] !== 'application/json') return c.body(null, 415)
  const parsed = sandboxMessage.safeParse(readJson(await c.req.text(), 'Check the test message and try again.'))
  if (!parsed.success) return c.json({ error: 'Check the test message and try again.' }, 400)
  const message = parsed.data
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
  const accepted = await receiveWebhook(request, secret, c.env.withDatabase, () => undefined, enqueueTest)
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
})
