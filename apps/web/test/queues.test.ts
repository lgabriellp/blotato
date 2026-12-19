import { createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type InstagramEvent, instagramGraph } from '@bloatato/core'
import { sql } from 'kysely'
import { afterAll, test as base, expect, vi } from 'vitest'
import { commit } from '../lib/database'
import { health, webhook } from '../lib/http'
import { processInbox, processOutbox, runJobs } from '../lib/jobs'
import { openStudio } from '../lib/local'
import { publish, read } from '../lib/queue'
import { claimAction, finishAction, linkInstagramAccount, receiveEvent } from '../lib/runtime'

const db = await openStudio()
afterAll(() => db.destroy())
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
async function createShop(db: Awaited<ReturnType<typeof openStudio>>) {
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
  const outgoing = (request: typeof fetch) =>
    processOutbox(db, () => instagramGraph(accountId, 'fake', request), tenant_id)
  const run = () => db.selectFrom('executions').selectAll().where('tenant_id', '=', tenant_id).executeTakeFirstOrThrow()
  return { tenant_id, accountId, comment, key, incoming, outgoing, run }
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
  const item = dm
    ? {
        messaging: [
          { sender: { id: 'mia' }, recipient: { id: account }, timestamp: Date.now(), message: { mid: id, text } },
        ],
      }
    : { changes: [{ field: 'comments', value: { id, from: { id: 'mia' }, media: { id: 'post' }, text } }] }
  return { object: 'instagram', entry: [{ id: account, ...item }] }
}
async function visible(tenant_id: string, queue: 'inbox' | 'outbox') {
  const table = sql.table(`pgmq.q_${queue}`)
  const { rows } = await sql<{
    vt: Date
    enqueued_at: Date
  }>`update ${table} set vt=clock_timestamp() where message->>'tenant_id'=${tenant_id} returning enqueued_at,vt`.execute(
    db,
  )
  expect(rows).toHaveLength(1)
}

test('verify Meta challenges and reject forged, malformed or unlinked notifications before scheduling', async ({
  shop,
}) => {
  const wake = vi.fn()
  const get = vi.fn(async () => db)
  const route = (req: Request) => webhook(req, secrets, get, wake)
  const challenge = new Request(`${url}?hub.mode=subscribe&hub.verify_token=challenge-token&hub.challenge=12345`)
  expect(await (await route(challenge)).text()).toBe('12345')
  expect((await route(new Request(url))).status).toBe(403)
  expect((await route(post(delivery(shop.accountId, 'c', 'pricing'), 'wrong'))).status).toBe(403)
  expect((await route(post({ object: 'page' }))).status).toBe(400)
  expect(get).not.toHaveBeenCalled()
  expect((await route(post(delivery('unlinked', 'c', 'pricing')))).status).toBe(200)
  expect(wake).not.toHaveBeenCalled()
  expect(await shop.incoming()).toBe(false)
  expect((await health(get)).status).toBe(200)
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
    const response = await webhook(post(delivery(shop.accountId, id, text, dm)), secrets, async () => db, wake)
    expect(response.status).toBe(200)
    expect(await shop.incoming()).toBe(true)
  }
  const sent: unknown[] = []
  const request: typeof fetch = async (input, init) => {
    const body = await new Request(input, init).json()
    sent.push(body)
    return Response.json(
      body.recipient ? { message_id: `receipt-${sent.length}`, recipient_id: 'mia' } : { id: 'reply-id' },
    )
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
  expect(
    (await sql`select 1 from pgmq.q_inbox where message->>'tenant_id'=${shop.tenant_id}`.execute(db)).rows,
  ).toEqual([])
})

test('LIM-02 a competing comment stays denied when its original conversation ends before dequeue', async ({ shop }) => {
  await receiveEvent(db, shop.comment)
  await webhook(
    post(delivery(shop.accountId, 'competing', 'pricing')),
    secrets,
    async () => db,
    () => {},
  )
  await shop.outgoing(async () => Response.json({ error: { code: 10 } }, { status: 400 }))
  expect((await shop.run()).status).toBe('failed')
  expect(await shop.incoming()).toBe(true)
  expect(await read(db, 'outbox', shop.tenant_id)).toBeUndefined()
  expect(
    await db
      .selectFrom('interactions')
      .select('denied_reason')
      .where('tenant_id', '=', shop.tenant_id)
      .where('event_id', '=', 'competing')
      .executeTakeFirst(),
  ).toEqual({ denied_reason: 'conversation_active' })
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
  await publish(db, 'outbox', { tenant_id: shop.tenant_id, execution_id: run.id, step_index: 4, attempts: 0 })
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
      const messages = await sql<{
        delay: number
      }>`select extract(epoch from vt-enqueued_at)::float as delay from pgmq.q_outbox
 where message->>'tenant_id'=${shop.tenant_id}`.execute(db)
      expect(messages.rows).toHaveLength(1)
      expect(messages.rows[0].delay).toBeGreaterThanOrEqual(2 ** attempt - 0.5)
      expect(messages.rows[0].delay).toBeLessThan(2 ** (attempt + 1) + 0.5)
      await visible(shop.tenant_id, 'outbox')
    }
  }
  expect(reject).toHaveBeenCalledTimes(4)
  expect((await shop.run()).status).toBe('failed')
  expect(
    await db.selectFrom('dead_letters').selectAll().where('tenant_id', '=', shop.tenant_id).execute(),
  ).toMatchObject([{ step_index: 1, attempts: 4, reason: 'transient_retries_exhausted' }])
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
  expect(await db.selectFrom('actions').selectAll().where('tenant_id', '=', shop.tenant_id).execute()).toMatchObject([
    { status: 'unknown', attempts: 1 },
  ])
  expect(await db.selectFrom('dead_letters').selectAll().where('tenant_id', '=', shop.tenant_id).execute()).toEqual([])
})

test('an aborted transition leaves the original inbox message available and rolls back the outbox', async ({
  shop,
}) => {
  await publish(db, 'inbox', { tenant_id: shop.tenant_id, event: shop.comment })
  await expect(
    db.transaction().execute(async (trx) => {
      const row = await read(trx, 'inbox', shop.tenant_id)
      await receiveEvent(trx, row.message.event)
      expect(await read(trx, 'outbox', shop.tenant_id)).toBeDefined()
      throw new Error('interrupted')
    }),
  ).rejects.toThrow('interrupted')
  expect(await read(db, 'outbox', shop.tenant_id)).toBeUndefined()
  expect(await shop.incoming()).toBe(true)
  expect((await shop.run()).status).toBe('running')
})

for (const cancel of [false, true]) {
  test(`${cancel ? 'DEL-15' : 'DEL-14'} a DM arriving before the prompt receipt ${cancel ? 'cannot escape a cancelled run' : 'can advance only its original prompt'}`, async ({
    shop,
  }) => {
    const { tenant_id } = shop
    const [run] = await receiveEvent(db, shop.comment)
    await shop.outgoing(async () => Response.json({ id: 'posted' }))
    const key = { tenant_id, execution_id: run.id, step_index: 2 }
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
    expect(await shop.run()).toMatchObject(
      cancel ? { status: 'cancelled', step_index: 2 } : { status: 'running', step_index: 4 },
    )
    expect(await db.selectFrom('interactions').selectAll().where('tenant_id', '=', tenant_id).execute()).toHaveLength(2)
    const send = vi.fn(async () => Response.json({ message_id: 'guide', recipient_id: 'mia' }))
    // The manually confirmed question still has its original queue entry.
    expect(await shop.outgoing(send)).toBe(true)
    expect(await shop.outgoing(send)).toBe(!cancel)
    expect(send).toHaveBeenCalledTimes(cancel ? 0 : 1)
  })
}

base.concurrent(
  'DEL-05 restart after a committed webhook and an unconfirmed send without replaying either',
  { timeout: 15000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bloatato-restart-'))
    let disk = await openStudio(directory)
    try {
      const { tenant_id, accountId } = await createShop(disk)
      const env = { ...secrets, INSTAGRAM_TOKENS: JSON.stringify({ [accountId]: 'test-only' }) }
      const receive = () =>
        webhook(
          post(delivery(accountId, 'c', 'pricing')),
          env,
          async () => disk,
          () => {},
        )
      expect((await receive()).status).toBe(200)
      await disk.destroy()
      disk = await openStudio(directory)
      const accepted = vi.fn(async () => Response.json({}, { status: 503 }))
      await runJobs(disk, env, false, accepted)
      expect(accepted).toHaveBeenCalledTimes(1)
      const time = new Date(Date.now() - 120000)
      await disk.updateTable('actions').set({ attempted_at: time }).where('tenant_id', '=', tenant_id).execute()
      await disk.destroy()
      disk = await openStudio(directory)
      const calls: string[] = []
      const request: typeof fetch = async (input, init) => {
        const req = new Request(input, init)
        calls.push(`${req.method} ${new URL(req.url).pathname}`)
        if (req.method === 'GET')
          return Response.json({
            data: [{ id: 'confirmed', text: reply, from: { id: accountId }, timestamp: time.toISOString() }],
          })
        return Response.json({ message_id: 'prompt', recipient_id: 'mia' })
      }
      await runJobs(disk, env, true, request)
      await receive()
      await runJobs(disk, env, true, request)
      expect(calls).toEqual(['GET /v27.0/c/replies', `POST /v27.0/${accountId}/messages`])
      expect(
        await disk.selectFrom('executions').selectAll().where('tenant_id', '=', tenant_id).execute(),
      ).toMatchObject([{ status: 'waiting', step_index: 3 }])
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
  await db
    .updateTable('executions')
    .set({ expires_at: new Date(0) })
    .where('tenant_id', '=', tenant_id)
    .execute()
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
