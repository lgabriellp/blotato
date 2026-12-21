import { commit } from '@bloatato/database'
import { actions, ageHistoryCheck, conversations, seedProfile, setAttempt } from '@bloatato/database/fixtures'
import { openConsole } from '@bloatato/database/local'
import { claimAction, finishAction, receiveEvent } from '@bloatato/database/runtime'
import { type DeliveryLookup, instagramGraph } from '@bloatato/instagram'
import { dm, incoming, link, reply, trigger, wait } from '@bloatato/testing/pricing'
import { afterAll, test as base, expect } from 'vitest'
import { reconcileDeliveries } from '../src/jobs.ts'

const db = await openConsole()
afterAll(() => db.destroy())
const test = base.extend('tenant', { auto: true }, async () => {
  const tenant_id = crypto.randomUUID()
  await seedProfile(db, tenant_id, `account-${tenant_id}`, false)
  return { tenant_id }
}).concurrent

const event = {
  type: 'comment.received' as const,
  occurredAt: 1700000000000,
  accountId: 'shop',
  contactId: 'mia',
  eventId: 'c',
  mediaId: 'post',
  text: 'pricing',
}
const message = {
  type: 'dm.received' as const,
  get occurredAt() {
    return Date.now()
  },
  accountId: 'shop',
  contactId: 'mia',
  eventId: 'm',
  text: 'mia@example.org',
}

function receive(tenant_id: string, input: Parameters<typeof receiveEvent>[1]) {
  return receiveEvent(db, { ...input, accountId: `account-${tenant_id}` })
}

function actionKey(run: { tenant_id: string; id: string; step_index: number }) {
  return { tenant_id: run.tenant_id, conversation_id: run.id, step_index: run.step_index }
}
async function enable(tenant_id: string, steps = [trigger, reply, dm, wait, link]) {
  const { automationId } = await commit(db, {
    type: 'automation',
    tenant_id,
    draft_config: { name: 'Pricing', cover: 0, steps },
  })
  const key = { tenant_id, id: automationId!, revision: 1 }
  const replies = steps
    .slice(1)
    .filter((s) => s.kind === 'trigger')
    .map((s) => {
      if (s.type === 'comment.received') return s.keyword
      return message.text
    })
  await commit(db, { ...key, type: 'approve', runs: [{ input: 'pricing', replies }] })
  await commit(db, { ...key, type: 'toggle', enabled: true })
  return key
}

const stale = new Date('2026-06-01T10:00:00.000Z')
async function interrupt(run: Parameters<typeof actionKey>[0]) {
  const claim = (await claimAction(db, actionKey(run)))!
  await setAttempt(db, run.tenant_id, stale, run.step_index)
  return claim
}

test('recovers a comment and a lost private reply from history, then routes the next DM exactly once', async ({
  tenant,
}) => {
  const { tenant_id } = tenant
  const accountId = `account-${tenant_id}`
  await enable(tenant_id)
  const [run] = await receive(tenant_id, event)
  const first = await interrupt(run)
  const calls: string[] = []
  const client = instagramGraph(accountId, 'test-token', async (input, init) => {
    const path = new URL(String(input)).pathname
    calls.push(`${init?.method} ${path}`)
    const from = { id: accountId }
    const created_time = stale.toISOString()
    if (path.endsWith('/replies'))
      return Response.json({ data: [{ id: 'public', from, text: reply.text, timestamp: created_time }] })
    if (path.endsWith('/conversations')) return Response.json({ data: [{ id: 'thread' }] })
    if (path.endsWith('/thread'))
      return Response.json({ id: 'thread', messages: { data: [{ id: 'prompt', created_time }] } })
    return Response.json({
      id: 'prompt',
      created_time,
      from,
      to: { data: [{ id: event.contactId }] },
      message: dm.text,
    })
  })
  expect(await reconcileDeliveries(db, client)).toMatchObject([{ status: 'matched', step_index: 1 }])
  expect(await finishAction(db, first, { resultId: 'late' })).toBeUndefined()
  const prompt = await interrupt({ ...run, step_index: 2 })
  const pending = await finishAction(db, prompt, { error: 'unknown' })
  expect(await reconcileDeliveries(db, client)).toMatchObject([{ status: 'matched', step_index: 2 }])
  expect(await reconcileDeliveries(db, client)).toEqual([])
  expect(calls).toEqual([
    'GET /v27.0/c/replies',
    'GET /v27.0/me/conversations',
    'GET /v27.0/thread',
    'GET /v27.0/prompt',
  ])
  const [waiting] = await conversations(db, tenant_id)
  expect(waiting).toMatchObject({ status: 'waiting', step_index: 3, expires_at: pending?.expires_at })
  const [resumed] = await receive(tenant_id, { ...message, replyTo: 'prompt' })
  expect(resumed).toMatchObject({ step_index: 4, id: run.id })
  expect(await actions(db, tenant_id)).toMatchObject([
    { status: 'accepted', result_id: 'public', attempts: 1, history_status: 'matched' },
    { status: 'accepted', result_id: 'prompt', attempts: 1, history_status: 'matched' },
    { status: 'pending', attempts: 0 },
  ])
})

test('rechecks missing, ambiguous or inaccessible history without sending again or reusing a receipt', async ({
  tenant,
}) => {
  const { tenant_id } = tenant
  const accountId = `account-${tenant_id}`
  await enable(tenant_id, [incoming, dm, dm])
  const [run] = await receive(tenant_id, message)
  const sent = (await claimAction(db, actionKey(run)))!
  const second = (await finishAction(db, sent, { resultId: 'used' }))!
  const claim = (await claimAction(db, actionKey(second)))!
  const lookups: DeliveryLookup[] = []
  const lookupDelivery = async (q: DeliveryLookup) => {
    lookups.push(q)
    if (lookups.length === 1) throw new Error('offline')
    if (lookups.length === 2) return { status: 'not_found' as const }
    if (lookups.length === 3) return { status: 'matched' as const, resultId: 'used' }
    return { status: 'matched' as const, resultId: 'confirmed' }
  }
  const client = { accountId, lookupDelivery }
  expect(await reconcileDeliveries(db, client)).toEqual([])
  await setAttempt(db, tenant_id, stale, 2)
  expect(await reconcileDeliveries(db, { accountId: 'unlinked', lookupDelivery })).toEqual([])
  for (const status of ['unavailable', 'not_found', 'ambiguous', 'matched']) {
    expect(await reconcileDeliveries(db, client)).toMatchObject([{ status }])
    expect(await reconcileDeliveries(db, client)).toEqual([])
    expect(await claimAction(db, claim)).toBeUndefined()
    await ageHistoryCheck(db, tenant_id, 2)
  }
  expect(lookups).toHaveLength(4)
  expect(lookups[0]).toEqual({ type: 'dm.send', contactId: message.contactId, text: dm.text, attemptedAt: stale })
  expect(await conversations(db, tenant_id)).toMatchObject([{ status: 'completed' }])
})

test('history results cannot advance cancelled work, race a receipt or advance twice', async ({ tenant }) => {
  const { tenant_id } = tenant
  const accountId = `account-${tenant_id}`
  const key = await enable(tenant_id, [trigger, reply, dm])
  for (const [race, advances, count, receipt] of [
    ['workers', 1, 2, 'workers'],
    ['receipt', 0, 2, 'direct'],
    ['disable', 0, 1, null],
  ] as const) {
    const [run] = await receive(tenant_id, { ...event, eventId: race, contactId: race })
    const claim = await interrupt(run)
    const client = {
      accountId,
      lookupDelivery: async () => {
        if (race === 'disable') await commit(db, { ...key, type: 'toggle', enabled: false })
        if (race === 'receipt') await finishAction(db, claim, { resultId: 'direct' })
        return { status: 'matched' as const, resultId: race }
      },
    }
    const checks = [reconcileDeliveries(db, client)]
    if (race === 'workers') checks.push(reconcileDeliveries(db, client))
    const results = (await Promise.all(checks)).flat()
    expect(results).toHaveLength(advances)
    const records = (await actions(db, tenant_id)).filter((action) => action.conversation_id === run.id)
    expect(records).toHaveLength(count)
    expect(records[0].result_id).toBe(receipt)
  }
})
