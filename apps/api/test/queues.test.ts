import { createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commit } from '@bloatato/database'
import {
  ageHistoryCheck,
  conversations,
  deadLetters,
  expireConversations,
  interactions,
  makeVisible,
  outboxDelays,
  setAttempt,
  actions as tenantActions,
} from '@bloatato/database/fixtures'
import { createGraphDatabase } from '@bloatato/database/graph-fixture'
import { openConsole } from '@bloatato/database/local'
import { connect } from '@bloatato/database/postgres'
import { pendingJobs, publish, read } from '@bloatato/database/queue'
import { atomic, claimAction, finishAction, linkInstagramAccount, receiveEvent } from '@bloatato/database/runtime'
import { type InstagramEvent, instagramGraph } from '@bloatato/instagram'
import { createFakeGraph } from '@bloatato/instagram/testing'
import { processInbox, processOutbox, reconcileDeliveries, runJobs } from '@bloatato/worker/jobs'
import { afterAll, test as base, expect, vi } from 'vitest'
import { health, type WithDatabase, webhook } from '../src/http.ts'

async function testDatabase() {
  if (process.env.TEST_POSTGRES_URL) return connect(process.env.TEST_POSTGRES_URL)
  return openConsole()
}
const db = await testDatabase()
const withDatabase: WithDatabase = (run) => run(db)
const instagram = await createGraphDatabase()
afterAll(() => db.destroy())
afterAll(() => instagram.destroy())
const question = "What's your email?"
const guide = 'https://example.org/pricing'
const reply = 'Sent you a DM!'
const config = {
  name: 'Guide',
  cover: 0,
  steps: [
    { kind: 'trigger', type: 'comment.received', keyword: 'pricing' },
    { kind: 'action', type: 'comment.send', text: reply },
    { kind: 'action', type: 'dm.send', text: question },
    { kind: 'trigger', type: 'dm.received', containsEmail: true },
    { kind: 'action', type: 'dm.send', text: guide },
  ],
}
async function createShop(db: Awaited<ReturnType<typeof openConsole>>) {
  const { tenant_id } = await commit(db, {
    type: 'tenant',
    name: 'North',
    handle: `shop_${crypto.randomUUID().slice(0, 8)}`,
  })
  const accountId = `ig_${tenant_id}`
  await linkInstagramAccount(db, tenant_id, accountId)
  const { automationId } = await commit(db, { type: 'automation', tenant_id, draft_config: config })
  const key = { tenant_id, id: automationId, revision: 1 }
  await commit(db, { ...key, type: 'approve', runs: [{ input: 'pricing', replies: ['mia@example.org'] }] })
  await commit(db, { ...key, type: 'toggle', enabled: true })
  const comment: InstagramEvent = {
    accountId,
    eventId: 'comment',
    mediaId: 'post',
    occurredAt: Date.now(),
    type: 'comment.received',
    contactId: 'mia',
    text: 'pricing',
  }
  const incoming = () => processInbox(db, tenant_id)
  const answer = async (replyTo?: string) => {
    await publish(db, 'inbox', {
      tenant_id,
      event: {
        type: 'dm.received',
        accountId,
        contactId: 'mia',
        eventId: 'email',
        replyTo,
        occurredAt: Date.now(),
        text: 'mia@example.org',
      },
    })
    expect(await incoming()).toBe(true)
  }
  const sentAt = new Date(Date.now() - 120_000)
  const graph = createFakeGraph(instagram, tenant_id, comment.contactId, { accountId, sentAt })
  const client = (request: typeof fetch) => instagramGraph(accountId, 'test-token', request)
  const outgoing = (request: typeof fetch = graph.request) => processOutbox(db, () => client(request), tenant_id)
  const recover = (request: typeof fetch = graph.request) => reconcileDeliveries(db, client(request))
  const actions = () => tenantActions(db, tenant_id)
  const run = async () => {
    const [conversation] = await conversations(db, tenant_id)
    if (!conversation) throw new Error('Missing conversation')
    return conversation
  }
  return { tenant_id, accountId, comment, key, incoming, outgoing, run, actions, graph, sentAt, recover, answer }
}
const test = base.extend('shop', { auto: true }, () => createShop(db)).concurrent

const url = 'https://example.org/api/instagram'
const secrets = { INSTAGRAM_APP_SECRET: 'test-secret', INSTAGRAM_VERIFY_TOKEN: 'challenge-token' }
function post(payload: unknown, secret = secrets.INSTAGRAM_APP_SECRET) {
  const body = JSON.stringify(payload)
  const mac = createHmac('sha256', secret).update(body).digest('hex')
  return new Request(url, { method: 'POST', body, headers: { 'X-Hub-Signature-256': `sha256=${mac}` } })
}
function delivery(account: string, id: string, text: string, dm = false) {
  if (dm) {
    const messaging = [
      { sender: { id: 'mia' }, recipient: { id: account }, timestamp: Date.now(), message: { mid: id, text } },
    ]
    return { object: 'instagram', entry: [{ id: account, messaging }] }
  }
  const changes = [{ field: 'comments', value: { id, from: { id: 'mia' }, media: { id: 'post' }, text } }]
  return { object: 'instagram', entry: [{ id: account, changes }] }
}
async function visible(tenant_id: string, queue: 'inbox' | 'outbox', database = db) {
  expect(await makeVisible(database, tenant_id, queue)).toBe(1)
}

test('verify Meta challenges and reject forged, malformed or unlinked notifications before scheduling', async ({
  shop,
}) => {
  const wake = vi.fn()
  const get = vi.fn(() => db)
  const route = (req: Request) => webhook(req, secrets, (run) => run(get()), wake)
  const challenge = new Request(`${url}?hub.mode=subscribe&hub.verify_token=challenge-token&hub.challenge=12345`)
  expect(await (await route(challenge)).text()).toBe('12345')
  expect((await route(new Request(url))).status).toBe(403)
  expect((await route(post(delivery(shop.accountId, 'c', 'pricing'), 'wrong'))).status).toBe(403)
  expect((await route(post({ object: 'page' }))).status).toBe(400)
  expect(get).not.toHaveBeenCalled()
  expect((await route(post(delivery('unlinked', 'c', 'pricing')))).status).toBe(200)
  // Missing either Meta secret turns the endpoint off before any database access.
  const partial = [
    {},
    { INSTAGRAM_APP_SECRET: secrets.INSTAGRAM_APP_SECRET },
    { INSTAGRAM_VERIFY_TOKEN: secrets.INSTAGRAM_VERIFY_TOKEN },
  ]
  for (const env of partial) {
    const off = vi.fn(() => {
      throw new Error('Unexpected database access')
    })
    expect((await webhook(challenge.clone(), env, off, wake)).status).toBe(404)
    expect((await webhook(post(delivery(shop.accountId, 'c', 'pricing')), env, off, wake)).status).toBe(404)
    expect(off).not.toHaveBeenCalled()
  }
  expect(wake).not.toHaveBeenCalled()
  expect(await shop.incoming()).toBe(false)
  expect((await health(withDatabase)).status).toBe(200)
  expect(
    (
      await health(async () => {
        throw new Error('offline')
      })
    ).status,
  ).toBe(503)
})

test('E2E-01 to E2E-04 signed events deliver one ordered guide across redeliveries and a corrected email', async ({
  shop,
}) => {
  const wake = vi.fn()
  const notify = async (id: string, text: string, dm = false) => {
    const response = await webhook(post(delivery(shop.accountId, id, text, dm)), secrets, withDatabase, wake)
    expect(response.status).toBe(200)
    expect(await shop.incoming()).toBe(true)
  }
  const sent: unknown[] = []
  const request: typeof fetch = async (input, init) => {
    const body = await new Request(input, init).json()
    sent.push(body)
    if (!body.recipient) return Response.json({ id: 'reply-id' })
    return Response.json({ message_id: `receipt-${sent.length}`, recipient_id: 'mia' })
  }
  await notify('bad', 'priced')
  expect(await shop.outgoing(request)).toBe(false)
  await notify('good', 'Can I get PRICING please?')
  await notify('good', 'Can I get PRICING please?')
  expect((await Promise.all([shop.outgoing(request), shop.outgoing(request)])).filter(Boolean)).toHaveLength(1)
  expect(await shop.outgoing(request)).toBe(true)
  expect(sent).toEqual([{ message: reply }, { recipient: { comment_id: 'good' }, message: { text: question } }])
  const waiting = await shop.run()
  expect(waiting.status).toBe('waiting')
  await notify('invalid', 'mia@', true)
  expect(await shop.run()).toEqual(waiting)
  await notify('valid', 'My email is mia@example.org', true)
  await notify('valid', 'My email is mia@example.org', true)
  expect(await shop.outgoing(request)).toBe(true)
  expect(await shop.outgoing(request)).toBe(false)
  expect(sent).toHaveLength(3)
  expect(sent[2]).toEqual({ recipient: { id: 'mia' }, message: { text: guide } })
  expect((await shop.run()).status).toBe('completed')
  expect(wake).toHaveBeenCalledTimes(6)
  expect(await pendingJobs(db, shop.tenant_id)).toBe(0)
})

test('LIM-02 a competing comment stays denied when its original conversation ends before dequeue', async ({ shop }) => {
  await receiveEvent(db, shop.comment)
  await webhook(post(delivery(shop.accountId, 'competing', 'pricing')), secrets, withDatabase, () => {})
  await shop.outgoing(async () => Response.json({ error: { code: 10 } }, { status: 400 }))
  expect((await shop.run()).status).toBe('failed')
  expect(await shop.incoming()).toBe(true)
  expect(await read(db, 'outbox', shop.tenant_id)).toBeUndefined()
  expect(await interactions(db, shop.tenant_id)).toContainEqual({
    event_id: 'competing',
    denied_reason: 'conversation_active',
  })
})

test('DEL-06 only the scheduled attempt can retry a confirmed rejection', async ({ shop }) => {
  const [run] = await receiveEvent(db, shop.comment)
  await shop.outgoing(async () => Response.json({ id: 'posted' }))
  await shop.outgoing(async () => Response.json({ message_id: 'question', recipient_id: 'mia' }))
  await receiveEvent(db, {
    type: 'dm.received',
    accountId: shop.accountId,
    contactId: 'mia',
    eventId: 'email',
    occurredAt: Date.now(),
    text: 'mia@example.org',
  })
  await shop.outgoing(async () => Response.json({ error: { code: 4 } }, { status: 429 }))
  await publish(db, 'outbox', { tenant_id: shop.tenant_id, conversation_id: run.id, step_index: 4, attempts: 0 })
  const send = vi.fn(async () => Response.json({ message_id: 'guide', recipient_id: 'mia' }))
  expect(await shop.outgoing(send)).toBe(true)
  expect(send).not.toHaveBeenCalled()
  await visible(shop.tenant_id, 'outbox')
  expect(await shop.outgoing(send)).toBe(true)
  expect(send).toHaveBeenCalledTimes(1)
  expect((await shop.run()).status).toBe('completed')
})

test('DEL-16 transient failures schedule three delayed retries before a single dead letter', async ({ shop }) => {
  await receiveEvent(db, shop.comment)
  const reject = vi.fn(async () => Response.json({ error: { code: 4 } }, { status: 429 }))
  for (let attempt = 1; attempt <= 4; attempt++) {
    expect(await shop.outgoing(reject)).toBe(true)
    expect(await shop.outgoing(reject)).toBe(false)
    if (attempt < 4) {
      const messages = await outboxDelays(db, shop.tenant_id)
      expect(messages).toHaveLength(1)
      expect(messages[0].delay).toBeGreaterThanOrEqual(2 ** attempt - 0.5)
      expect(messages[0].delay).toBeLessThan(2 ** (attempt + 1) + 0.5)
      await visible(shop.tenant_id, 'outbox')
    }
  }
  expect(reject).toHaveBeenCalledTimes(4)
  expect((await shop.run()).status).toBe('failed')
  expect(await deadLetters(db, shop.tenant_id)).toMatchObject([
    { step_index: 1, attempts: 4, reason: 'transient_retries_exhausted' },
  ])
})

test('DEL-07 a permanently rejected question closes the run without repeating the public reply', async ({ shop }) => {
  await receiveEvent(db, shop.comment)
  await shop.outgoing()
  const reject = vi.fn(async () => Response.json({ error: { code: 10 } }, { status: 403 }))
  await shop.outgoing(reject)
  expect(reject).toHaveBeenCalledTimes(1)
  expect(await shop.run()).toMatchObject({ status: 'failed', expires_at: null })
  expect(await shop.actions()).toMatchObject([
    { status: 'accepted', step_index: 1, attempts: 1 },
    { status: 'failed', step_index: 2, attempts: 1, result_id: null },
  ])
  expect(await receiveEvent(db, shop.comment)).toEqual([])
  expect(await shop.outgoing()).toBe(false)
  expect(await shop.graph.deliveries()).toMatchObject([{ body: { message: reply } }])
})

test('DEL-08 losing a receipt or an outbox lease cannot authorize a second send', async ({ shop }) => {
  await receiveEvent(db, shop.comment)
  const lost = vi.fn(async () => {
    await visible(shop.tenant_id, 'outbox')
    await shop.outgoing(lost)
    throw new Error('connection closed after acceptance')
  })
  await shop.outgoing(lost)
  expect(lost).toHaveBeenCalledTimes(1)
  expect(await shop.outgoing(lost)).toBe(false)
  expect(await shop.actions()).toMatchObject([{ status: 'unknown', attempts: 1 }])
  expect(await deadLetters(db, shop.tenant_id)).toEqual([])
})

test('DEL-01 competing workers consume duplicate notifications and duplicate jobs with one public reply', async ({
  shop,
}) => {
  const { tenant_id, comment, incoming, outgoing, graph } = shop
  await Promise.all([
    publish(db, 'inbox', { tenant_id, event: comment }),
    publish(db, 'inbox', { tenant_id, event: comment }),
  ])
  expect(await Promise.all([incoming(), incoming()])).toEqual([true, true])
  const runs = await conversations(db, tenant_id)
  expect(runs).toHaveLength(1)
  await publish(db, 'outbox', { tenant_id, conversation_id: runs[0].id, step_index: 1, attempts: 0 })
  const send = vi.fn(graph.request)
  expect(await Promise.all([outgoing(send), outgoing(send)])).toEqual([true, true])
  expect(send).toHaveBeenCalledTimes(1)
  expect(await graph.deliveries()).toMatchObject([{ body: { message: reply } }])
  expect(await shop.actions()).toMatchObject([
    { status: 'accepted', step_index: 1, attempts: 1 },
    { status: 'pending', step_index: 2, attempts: 0 },
  ])
})

test('DEL-11 and DEL-12 a lost prompt receipt survives unavailable and delayed history without resending', async ({
  shop,
}) => {
  const { tenant_id, graph, sentAt } = shop
  await receiveEvent(db, shop.comment)
  await shop.outgoing()
  await shop.outgoing(async (...args) => {
    await graph.request(...args)
    throw new Error('connection reset after acceptance')
  })
  const deliveries = await graph.deliveries()
  expect(deliveries).toMatchObject([{ body: { message: reply } }, { body: { message: { text: question } } }])
  const promptId = String(deliveries[1].id)
  const { expires_at } = await shop.run()
  expect(expires_at).toBeInstanceOf(Date)
  await setAttempt(db, tenant_id, sentAt, 2)
  const history = vi
    .fn(graph.request)
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ data: [] }))
  for (const status of ['unavailable', 'not_found']) {
    expect(await shop.recover(history)).toMatchObject([{ status }])
    expect((await shop.actions())[1]).toMatchObject({
      status: 'unknown',
      result_id: null,
      attempts: 1,
      history_status: status,
    })
    expect(await shop.run()).toMatchObject({ status: 'running', step_index: 2, expires_at })
    expect(await shop.outgoing()).toBe(false)
    expect(await shop.recover(history)).toEqual([])
    await ageHistoryCheck(db, tenant_id, 2)
  }
  const results = await Promise.all([shop.recover(history), shop.recover(history)])
  expect(results.flat()).toMatchObject([{ status: 'matched', step_index: 2 }])
  expect(new Set(history.mock.calls.map(([, init]) => init?.method))).toEqual(new Set(['GET']))
  expect((await shop.actions())[1]).toMatchObject({ status: 'accepted', result_id: promptId, attempts: 1 })
  expect(await shop.run()).toMatchObject({ status: 'waiting', step_index: 3, expires_at })
  await shop.answer(promptId)
  expect(await shop.outgoing()).toBe(true)
  expect(await shop.outgoing()).toBe(false)
  expect(await graph.deliveries()).toMatchObject([
    ...deliveries,
    { body: { recipient: { id: 'mia' }, message: { text: guide } } },
  ])
  expect((await shop.run()).status).toBe('completed')
})

function attemptTimes(sentAt: Date, attempts: number) {
  // Keep any rejected attempt outside the delivery window.
  if (attempts === 2) return { attemptedAt: new Date(sentAt.getTime() - 120_000), retriedAt: sentAt }
  return { attemptedAt: sentAt }
}

for (const { name, attempts, ambiguous } of [
  { name: 'DEL-08 recover a guide accepted before a 503', attempts: 1, ambiguous: false },
  { name: 'DEL-06 recover a guide accepted on retry after throttling', attempts: 2, ambiguous: false },
  { name: 'DEL-12 leave two identical guide DMs unresolved', attempts: 1, ambiguous: true },
]) {
  test(name, async ({ shop }) => {
    const { tenant_id, accountId, graph, sentAt } = shop
    await receiveEvent(db, shop.comment)
    await shop.outgoing()
    await shop.outgoing()
    await shop.answer()
    if (attempts === 2) {
      await shop.outgoing(async () => new Response(null, { status: 429 }))
      expect(await shop.outgoing()).toBe(false)
      await visible(tenant_id, 'outbox')
    }
    await shop.outgoing(async (...args) => {
      await graph.request(...args)
      return new Response(null, { status: 503 })
    })
    const pending = (await shop.actions())[2]
    expect(pending).toMatchObject({ status: 'unknown', attempts })
    if (attempts === 1) expect(pending.retried_at).toBeNull()
    if (attempts === 2) expect(pending.retried_at).toBeInstanceOf(Date)
    const delivered = await graph.deliveries()
    expect(delivered).toHaveLength(3)
    expect(delivered[2].body).toEqual({ recipient: { id: 'mia' }, message: { text: guide } })
    if (ambiguous) await instagramGraph(accountId, 'test-token', graph.request).sendMessage('mia', guide)
    const { attemptedAt, retriedAt } = attemptTimes(sentAt, attempts)
    await setAttempt(db, tenant_id, attemptedAt, 4, retriedAt)
    const recovery = await shop.recover()
    const action = (await shop.actions())[2]
    const run = await shop.run()
    expect(await shop.outgoing()).toBe(false)
    if (ambiguous) {
      expect(recovery).toMatchObject([{ status: 'ambiguous', step_index: 4 }])
      expect(action).toMatchObject({ status: 'unknown', history_status: 'ambiguous', result_id: null, attempts })
      expect(run.status).toBe('running')
      expect(await graph.deliveries()).toHaveLength(4)
      return
    }
    expect(recovery).toMatchObject([{ status: 'matched', step_index: 4 }])
    expect(action).toMatchObject({
      status: 'accepted',
      history_status: 'matched',
      result_id: String(delivered[2].id),
      attempts,
    })
    expect(run.status).toBe('completed')
    expect(await graph.deliveries()).toHaveLength(3)
  })
}

test('DEL-15 disabling during a send prevents the late receipt from scheduling a prompt', async ({ shop }) => {
  await receiveEvent(db, shop.comment)
  await shop.outgoing(async (...args) => {
    const receipt = await shop.graph.request(...args)
    await commit(db, { type: 'toggle', ...shop.key, enabled: false })
    return receipt
  })
  expect(await shop.run()).toMatchObject({ status: 'cancelled', step_index: 1 })
  expect(await shop.outgoing()).toBe(false)
  expect(await shop.graph.deliveries()).toMatchObject([{ body: { message: reply } }])
  expect(await shop.actions()).toMatchObject([{ step_index: 1, attempts: 1, result_id: null }])
})

test('an aborted transition leaves the original inbox message available and rolls back the outbox', async ({
  shop,
}) => {
  await publish(db, 'inbox', { tenant_id: shop.tenant_id, event: shop.comment })
  await expect(
    atomic(db, async (trx) => {
      const row = await read(db, 'inbox', shop.tenant_id, trx)
      await receiveEvent(db, row.message.event, undefined, trx)
      expect(await read(db, 'outbox', shop.tenant_id, trx)).toBeDefined()
      throw new Error('interrupted')
    }),
  ).rejects.toThrow('interrupted')
  expect(await read(db, 'outbox', shop.tenant_id)).toBeUndefined()
  expect(await shop.incoming()).toBe(true)
  expect((await shop.run()).status).toBe('running')
})

for (const { name, cancel, status, step_index, sends } of [
  {
    name: 'DEL-14 a DM arriving before the prompt receipt can advance only its original prompt',
    cancel: false,
    status: 'running',
    step_index: 4,
    sends: 1,
  },
  {
    name: 'DEL-15 a DM arriving before the prompt receipt cannot escape a cancelled run',
    cancel: true,
    status: 'cancelled',
    step_index: 2,
    sends: 0,
  },
]) {
  test(name, async ({ shop }) => {
    const { tenant_id } = shop
    const [run] = await receiveEvent(db, shop.comment)
    await shop.outgoing(async () => Response.json({ id: 'posted' }))
    const key = { tenant_id, conversation_id: run.id, step_index: 2 }
    const claim = (await claimAction(db, key))!
    const event: InstagramEvent = {
      type: 'dm.received',
      contactId: 'mia',
      accountId: shop.accountId,
      eventId: 'early',
      replyTo: 'question',
      text: 'mia@example.org',
      occurredAt: Date.now(),
    }
    await publish(db, 'inbox', { tenant_id, event })
    expect(await shop.incoming()).toBe(true)
    expect((await shop.run()).step_index).toBe(2)
    if (cancel) await commit(db, { type: 'toggle', ...shop.key, enabled: false })
    await finishAction(db, claim, { resultId: 'question' })
    await visible(tenant_id, 'inbox')
    expect(await shop.incoming()).toBe(true)
    expect(await shop.run()).toMatchObject({ status, step_index })
    expect(await interactions(db, tenant_id)).toHaveLength(2)
    const send = vi.fn(async () => Response.json({ message_id: 'guide', recipient_id: 'mia' }))
    // The manually confirmed question still has its original queue entry.
    expect(await shop.outgoing(send)).toBe(true)
    expect(await shop.outgoing(send)).toBe(!cancel)
    expect(send).toHaveBeenCalledTimes(sends)
  })
}

base.concurrent(
  'DEL-05 restart after a committed webhook and an unconfirmed send without replaying either',
  { timeout: 15000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bloatato-restart-'))
    let disk = await openConsole(directory)
    try {
      const { tenant_id, accountId, graph, sentAt } = await createShop(disk)
      const env = { ...secrets, INSTAGRAM_TOKENS: JSON.stringify({ [accountId]: 'test-token' }) }
      const receive = () =>
        webhook(
          post(delivery(accountId, 'c', 'pricing')),
          env,
          (run) => run(disk),
          () => {},
        )
      expect((await receive()).status).toBe(200)
      await disk.destroy()
      disk = await openConsole(directory)
      // Lose the worker's database connection after publication but before receipt + ack.
      const interrupt: typeof fetch = async (...args) => {
        const receipt = await graph.request(...args)
        await disk.destroy()
        return receipt
      }
      await expect(runJobs(disk, env, false, interrupt)).rejects.toThrow('driver has already been destroyed')
      disk = await openConsole(directory)
      const [published] = await graph.deliveries()
      expect(published).toMatchObject({ path: '/v27.0/c/replies', body: { message: reply } })
      const stranded = await setAttempt(disk, tenant_id, sentAt)
      expect(stranded).toEqual([{ status: 'sending', attempts: 1, result_id: null }])
      await visible(tenant_id, 'outbox', disk)
      const calls: string[] = []
      const request: typeof fetch = async (input, init) => {
        const req = new Request(input, init)
        calls.push(`${req.method} ${new URL(req.url).pathname}`)
        return graph.request(req)
      }
      await runJobs(disk, env, false, request)
      expect(calls).toEqual([])
      await runJobs(disk, env, true, request)
      await receive()
      await runJobs(disk, env, true, request)
      expect(calls).toEqual(['GET /v27.0/c/replies', `POST /v27.0/${accountId}/messages`])
      const delivered = await graph.deliveries()
      expect(delivered).toMatchObject([
        published,
        { body: { recipient: { comment_id: 'c' }, message: { text: question } } },
      ])
      expect(await tenantActions(disk, tenant_id)).toMatchObject([
        { status: 'accepted', result_id: String(published.id), attempts: 1, history_status: 'matched' },
        { status: 'accepted', result_id: String(delivered[1].id), attempts: 1 },
      ])
      expect(await conversations(disk, tenant_id)).toMatchObject([{ status: 'waiting', step_index: 3 }])
    } finally {
      await disk.destroy()
      await rm(directory, { recursive: true, force: true })
    }
  },
)

test('E2E-05 and E2E-06 an expired reply stays closed when an independent DM rule also matches', async ({ shop }) => {
  const { tenant_id, accountId } = shop
  await receiveEvent(db, shop.comment)
  await shop.outgoing(async () => Response.json({ id: 'sent' }))
  await shop.outgoing(async () => Response.json({ message_id: 'prompt', recipient_id: 'mia' }))
  const { automationId } = await commit(db, {
    type: 'automation',
    tenant_id,
    draft_config: {
      ...config,
      steps: [
        { kind: 'trigger', type: 'dm.received' },
        { kind: 'action', type: 'dm.send', text: 'Hello' },
      ],
    },
  })
  const key = { tenant_id, id: automationId, revision: 1 }
  await commit(db, { ...key, type: 'approve', runs: [{ input: 'Hi', replies: [] }] })
  await commit(db, { ...key, type: 'toggle', enabled: true })
  await expireConversations(db, tenant_id)
  await publish(db, 'inbox', {
    tenant_id,
    event: {
      type: 'dm.received',
      accountId,
      eventId: 'late',
      contactId: 'mia',
      replyTo: 'prompt',
      occurredAt: Date.now(),
      text: 'mia@example.org',
    },
  })
  expect(await shop.incoming()).toBe(true)
  expect((await shop.run()).status).toBe('expired')
  expect(await read(db, 'outbox', tenant_id)).toBeUndefined()
})
