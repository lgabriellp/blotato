import { commit, readConsole } from '@bloatato/database'
import { actions, conversations, seedProfile, setAttempt } from '@bloatato/database/fixtures'
import { openConsole } from '@bloatato/database/local'
import { connect } from '@bloatato/database/postgres'
import { pendingJobs, publish } from '@bloatato/database/queue'
import { claimAction, linkInstagramAccount, receiveEvent } from '@bloatato/database/runtime'
import { afterEach, expect, test, vi } from 'vitest'
import worker from '../src/edge.ts'
import { runJobs } from '../src/jobs.ts'

vi.mock('@bloatato/database/postgres', () => ({ connect: vi.fn() }))

async function scenario(test = true) {
  const db = await openConsole()
  const tenant_id = crypto.randomUUID()
  const accountId = `test:${tenant_id}`
  await seedProfile(db, tenant_id, accountId, test)
  const { automationId } = await commit(db, {
    type: 'automation',
    tenant_id,
    draft_config: {
      name: 'Pricing',
      cover: 0,
      steps: [
        { kind: 'trigger', type: 'comment.received', keyword: 'pricing' },
        { kind: 'action', type: 'comment.send', text: 'Sent you a DM!' },
        { kind: 'action', type: 'dm.send', text: "What's your email?" },
        { kind: 'trigger', type: 'dm.received', containsEmail: true },
        { kind: 'action', type: 'dm.send', text: 'https://example.org/pricing' },
      ],
    },
  })
  const key = { tenant_id, id: automationId, revision: 1 }
  await commit(db, { ...key, type: 'approve', runs: [{ input: 'pricing', replies: ['mia@example.org'] }] })
  await commit(db, { ...key, type: 'toggle', enabled: true })
  const comment = {
    accountId,
    contactId: 'mia',
    type: 'comment.received' as const,
    mediaId: 'post',
    eventId: 'comment',
    text: 'pricing',
    occurredAt: Date.now(),
  }
  return { db, tenant_id, accountId, comment }
}

afterEach(() => vi.restoreAllMocks())

test('DEL-17 the smoke endpoint drains one test profile through follow-ups and preserves other profiles and delayed jobs', async () => {
  const { db, tenant_id, comment, accountId } = await scenario()
  const destroy = db.destroy.bind(db)
  vi.spyOn(db, 'destroy').mockResolvedValue()
  vi.mocked(connect).mockReturnValue(db)
  const drain = (id: string) =>
    worker.fetch(new Request(`https://internal/test-tenants/${id}/drain`, { method: 'POST' }), { DATABASE_URL: 'test' })
  try {
    const live = await commit(db, { type: 'tenant', name: 'Live', handle: 'live', test: true })
    expect(live.tenants.find((t) => t.tenant_id === live.tenant_id)?.test).toBe(false)
    await commit(db, { type: 'tenant', tenant_id, name: 'Smoke', handle: 'smoke', test: false })
    expect((await readConsole(db)).tenants.find((t) => t.tenant_id === tenant_id)?.test).toBe(true)
    await expect(linkInstagramAccount(db, tenant_id, '12345')).rejects.toThrow()
    await publish(db, 'inbox', { tenant_id: live.tenant_id, event: { ...comment, accountId: 'live' } })
    expect((await drain(live.tenant_id)).status).toBe(404)
    expect((await drain(crypto.randomUUID())).status).toBe(404)
    for (let i = 0; i < 15; i++) await publish(db, 'inbox', { tenant_id, event: comment })
    const response = await drain(tenant_id)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ tenant_id, pending: 0 })
    const run = () => conversations(db, tenant_id)
    expect(await run()).toMatchObject([{ status: 'waiting' }])
    await publish(db, 'inbox', {
      tenant_id,
      event: {
        type: 'dm.received',
        accountId,
        contactId: 'mia',
        eventId: 'answer',
        text: 'mia@example.org',
        occurredAt: Date.now(),
      },
    })
    expect((await drain(tenant_id)).status).toBe(200)
    expect(await run()).toMatchObject([{ status: 'completed' }])
    const receipts = await actions(db, tenant_id)
    expect(receipts).toHaveLength(3)
    expect(receipts.every((a) => a.status === 'accepted' && a.result_id?.startsWith('test:'))).toBe(true)
    expect(await pendingJobs(db, live.tenant_id)).toBe(1)
    await publish(db, 'inbox', { tenant_id, event: comment }, 60)
    const delayed = await drain(tenant_id)
    expect(delayed.status).toBe(202)
    expect(await delayed.json()).toEqual({ tenant_id, pending: 1 })
  } finally {
    await destroy()
  }
})

test('DEL-18 scheduled recovery never sends to Meta or looks up delivery history for a test tenant with credentials', async () => {
  const { db, tenant_id, accountId, comment } = await scenario()
  try {
    const [run] = await receiveEvent(db, comment)
    await claimAction(db, { tenant_id, conversation_id: run.id, step_index: run.step_index })
    await setAttempt(db, tenant_id, new Date(0))
    await publish(db, 'inbox', { tenant_id, event: { ...comment, eventId: 'second', contactId: 'leo' } })
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected Meta call'))
    await runJobs(db, { INSTAGRAM_TOKENS: JSON.stringify({ [accountId]: 'token' }) }, true, request)
    expect(request).not.toHaveBeenCalled()
    const sent = (await actions(db, tenant_id)).filter((action) => action.status === 'accepted')
    expect(sent).toHaveLength(2)
  } finally {
    await db.destroy()
  }
})

test('DEL-19 without Instagram credentials the jobs worker never calls Meta and keeps live deliveries queued', async () => {
  const { db, tenant_id, comment } = await scenario(false)
  try {
    const [run] = await receiveEvent(db, comment)
    await claimAction(db, { tenant_id, conversation_id: run.id, step_index: run.step_index })
    // An interrupted send would trigger a history lookup if credentials existed.
    await setAttempt(db, tenant_id, new Date(0))
    await publish(db, 'inbox', { tenant_id, event: { ...comment, eventId: 'second', contactId: 'leo' } })
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected Meta call'))
    await runJobs(db, {}, true, request)
    await runJobs(db, { INSTAGRAM_TOKENS: '', INSTAGRAM_HISTORY_TOKENS: '' }, false, request)
    expect(request).not.toHaveBeenCalled()
    const accepted = (await actions(db, tenant_id)).filter((action) => action.status === 'accepted')
    expect(accepted).toHaveLength(0)
    expect(await pendingJobs(db, tenant_id)).toBeGreaterThan(0)
  } finally {
    await db.destroy()
  }
})
