import { type ConfigInput, InputError } from '@bloatato/contracts'
import { sql } from 'kysely'
import { afterAll, expect, test } from 'vitest'
import { commit, readConsole } from '../src/database.ts'
import { openConsole } from '../src/local.ts'
import { claimAction, finishAction, linkInstagramAccount, receiveEvent } from '../src/runtime.ts'

const db = await openConsole()
afterAll(() => db.destroy())

const pricing: ConfigInput = {
  name: 'Pricing',
  cover: 1,
  steps: [
    { kind: 'trigger', type: 'comment.received', keyword: 'pricing' },
    { kind: 'action', type: 'dm.send', text: "What's your email?" },
    { kind: 'trigger', type: 'dm.received', containsEmail: true },
    { kind: 'action', type: 'dm.send', text: 'https://example.org/pricing' },
  ],
}

test.concurrent('WF-11 existing waits and pending prompts keep their version’s deadline', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.shortenReplyWindow({ fromDays: 7, toDays: 1 })

  expect(env.getWaits()).toMatchObject([
    { status: 'waiting', reply_days: 7 },
    { status: 'waiting', reply_days: 7 },
    { status: 'waiting', reply_days: 1 },
  ])
  expect(env.getWindows()).toEqual([7 * 86400000, 7 * 86400000, 86400000])
  expect(env.getOriginalWait()).toEqual(env.getMia())
  expect(env.getRewrite()).toMatchObject({
    message: expect.stringContaining('Cannot replay or rewrite a conversation'),
  })
  expect(env.getPendingRevision()).toBe(1)
  expect(env.getNewRevision()).toBe(2)
  expect(env.getGuide()).toEqual(pricing.steps[3])
  expect(env.getCompleted()).toMatchObject({ id: env.getMia().id, status: 'completed' })
  expect(env.getLateReply()).toEqual([])
  expect(env.getExpired()).toMatchObject({ status: 'expired' })
})

test.concurrent('WF-11 older workflows default to seven days and only valid edits replace them', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.editReplyWindow({ invalid: [null, '', 0, -1, 1.5, '7', 366], valid: 365 })

  expect(env.getDefaultDays()).toBe(7)
  expect(env.getLegacyDays()).toBe(7)
  expect(env.getInvalidEdits()).toEqual(Array(7).fill(expect.any(InputError)))
  expect(env.getSaved()).toMatchObject({ revision: 2, draft_config: { replyDays: 365 } })
})

class TestEnv {
  private tenant_id!: string
  async setupTenant() {
    this.tenant_id = await createTenant()
  }
  private shortenReplyWindowResult!: Awaited<ReturnType<typeof shortenReplyWindow>>
  async shortenReplyWindow(options: { fromDays: number; toDays: number }) {
    this.shortenReplyWindowResult = await shortenReplyWindow(this.tenant_id, options)
  }
  getMia = () => this.shortenReplyWindowResult.mia
  getWaits = () => this.shortenReplyWindowResult.waits
  getWindows = () => this.shortenReplyWindowResult.windows
  getOriginalWait = () => this.shortenReplyWindowResult.originalWait
  getRewrite = () => this.shortenReplyWindowResult.rewrite
  getPendingRevision = () => this.shortenReplyWindowResult.pendingRevision
  getNewRevision = () => this.shortenReplyWindowResult.newRevision
  getGuide = () => this.shortenReplyWindowResult.guide
  getCompleted = () => this.shortenReplyWindowResult.completed
  getLateReply = () => this.shortenReplyWindowResult.lateReply
  getExpired = () => this.shortenReplyWindowResult.expired

  private editReplyWindowResult!: Awaited<ReturnType<typeof editReplyWindow>>
  async editReplyWindow(options: { invalid: unknown[]; valid: number }) {
    this.editReplyWindowResult = await editReplyWindow(this.tenant_id, options)
  }
  getDefaultDays = () => this.editReplyWindowResult.defaultDays
  getLegacyDays = () => this.editReplyWindowResult.legacyDays
  getInvalidEdits = () => this.editReplyWindowResult.invalidEdits
  getSaved = () => this.editReplyWindowResult.saved
}

async function createTenant() {
  const { tenant_id } = await commit(db, {
    type: 'tenant',
    name: 'North',
    handle: `shop_${crypto.randomUUID().slice(0, 8)}`,
  })
  await linkInstagramAccount(db, tenant_id, tenant_id)
  return tenant_id
}

async function rejection(operation: Promise<unknown>) {
  try {
    await operation
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('Expected the operation to reject')
}

async function shortenReplyWindow(tenant_id: string, { fromDays, toDays }: { fromDays: number; toDays: number }) {
  const waits: Awaited<ReturnType<typeof finishAction>>[] = []
  const windows: number[] = []

  const change = { type: 'automation', tenant_id }
  const { automationId: id } = await commit(db, { ...change, draft_config: { ...pricing, replyDays: fromDays } })
  async function activate(revision: number) {
    const key = { tenant_id, id, revision }
    await commit(db, { ...key, type: 'approve', runs: [{ input: 'pricing', replies: ['mia@example.org'] }] })
    await commit(db, { ...key, type: 'toggle', enabled: true })
  }
  async function start(contactId: string) {
    const [run] = await receiveEvent(db, {
      type: 'comment.received',
      eventId: contactId,
      mediaId: 'post',
      accountId: tenant_id,
      contactId,
      occurredAt: Date.now(),
      text: 'pricing',
    })
    return { tenant_id, conversation_id: run.id, step_index: run.step_index }
  }
  async function ask(key: Awaited<ReturnType<typeof start>>) {
    const claim = await claimAction(db, key)
    const run = await finishAction(db, claim!, { resultId: key.conversation_id })
    waits.push(run)
    windows.push(run!.expires_at!.getTime() - run!.updated_at.getTime())
    return run!
  }
  const reply = (contactId: string) =>
    receiveEvent(db, {
      type: 'dm.received',
      accountId: tenant_id,
      contactId,
      eventId: contactId,
      occurredAt: Date.now(),
      text: `${contactId}@example.org`,
    })
  await activate(1)
  const mia = await ask(await start('mia'))
  const pending = await start('ava')
  await commit(db, { ...change, id, revision: 1, draft_config: { ...pricing, replyDays: toDays } })
  await activate(2)
  const runs = db.selectFrom('conversations').selectAll().where('tenant_id', '=', tenant_id)
  const originalWait = await runs.where('id', '=', mia.id).executeTakeFirst()
  const observedRewrite = await rejection(
    db
      .updateTable('conversations')
      .set({ reply_days: toDays })
      .where('tenant_id', '=', tenant_id)
      .where('id', '=', mia.id)
      .execute(),
  )
  const pendingRevision = (await ask(pending)).automation_revision
  const leo = await ask(await start('leo'))
  const newRevision = leo.automation_revision

  // Move both deadlines earlier to simulate two days passing.
  await db
    .updateTable('conversations')
    .set({ expires_at: sql<Date>`expires_at - interval '2 days'` })
    .where('tenant_id', '=', tenant_id)
    .execute()
  const [resumed] = await reply('mia')
  const guide = await claimAction(db, { tenant_id, conversation_id: resumed.id, step_index: resumed.step_index })
  const observedGuide = guide?.step
  const observedCompleted = await finishAction(db, guide!, { resultId: 'guide' })
  const lateReply = await reply('leo')
  const observedExpired = await runs.where('id', '=', leo.id).executeTakeFirst()

  return {
    mia,
    waits,
    windows,
    originalWait,
    rewrite: observedRewrite,
    pendingRevision,
    newRevision,
    guide: observedGuide,
    completed: observedCompleted,
    lateReply,
    expired: observedExpired,
  }
}

async function editReplyWindow(tenant_id: string, { invalid, valid }: { invalid: unknown[]; valid: number }) {
  const invalidEdits = []

  const create = { tenant_id, type: 'automation', draft_config: pricing }
  const { automationId: id } = await commit(db, create)
  const load = async () => (await readConsole(db)).automations.find((a) => a.id === id)
  const defaultDays = (await load())?.draft_config.replyDays
  await db
    .updateTable('automations')
    .set({ draft_config: pricing })
    .where('tenant_id', '=', tenant_id)
    .where('id', '=', id!)
    .execute()
  const legacyDays = (await load())?.draft_config.replyDays
  const edit = (replyDays: unknown) =>
    commit(db, { ...create, id, revision: 1, draft_config: { ...pricing, replyDays } })
  for (const value of invalid) invalidEdits.push(await rejection(edit(value)))
  await edit(valid)
  const saved = await load()

  return { defaultDays, legacyDays, invalidEdits, saved }
}
