import { type ConfigInput, InputError } from '@bloatato/contracts'
import { sql } from 'kysely'
import { afterAll, test as base, expect } from 'vitest'
import { commit, readConsole } from '../src/database.ts'
import { openConsole } from '../src/local.ts'
import { claimAction, finishAction, linkInstagramAccount, receiveEvent } from '../src/runtime.ts'

const db = await openConsole()
afterAll(() => db.destroy())
const test = base.extend('tenant_id', { auto: true }, async () => {
  const { tenant_id } = await commit(db, {
    type: 'tenant',
    name: 'North',
    handle: `shop_${crypto.randomUUID().slice(0, 8)}`,
  })
  await linkInstagramAccount(db, tenant_id, tenant_id)
  return tenant_id
}).concurrent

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

test('WF-11 existing waits and pending prompts keep their version’s deadline', async ({ tenant_id }) => {
  const change = { type: 'automation', tenant_id }
  const { automationId: id } = await commit(db, { ...change, draft_config: { ...pricing, replyDays: 7 } })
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
  async function ask(key: Awaited<ReturnType<typeof start>>, days: number) {
    const claim = await claimAction(db, key)
    const run = await finishAction(db, claim!, { resultId: key.conversation_id })
    expect(run).toMatchObject({ status: 'waiting', reply_days: days })
    expect(run!.expires_at!.getTime() - run!.updated_at.getTime()).toBe(days * 86400000)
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
  const mia = await ask(await start('mia'), 7)
  const pending = await start('ava')
  await commit(db, { ...change, id, revision: 1, draft_config: { ...pricing, replyDays: 1 } })
  await activate(2)
  const runs = db.selectFrom('conversations').selectAll().where('tenant_id', '=', tenant_id)
  expect(await runs.where('id', '=', mia.id).executeTakeFirst()).toEqual(mia)
  await expect(
    db
      .updateTable('conversations')
      .set({ reply_days: 1 })
      .where('tenant_id', '=', tenant_id)
      .where('id', '=', mia.id)
      .execute(),
  ).rejects.toThrow('Cannot replay or rewrite a conversation')
  expect((await ask(pending, 7)).automation_revision).toBe(1)
  const leo = await ask(await start('leo'), 1)
  expect(leo.automation_revision).toBe(2)

  // Move both deadlines earlier to simulate two days passing.
  await db
    .updateTable('conversations')
    .set({ expires_at: sql<Date>`expires_at - interval '2 days'` })
    .where('tenant_id', '=', tenant_id)
    .execute()
  const [resumed] = await reply('mia')
  const guide = await claimAction(db, { tenant_id, conversation_id: resumed.id, step_index: resumed.step_index })
  expect(guide?.step).toEqual(pricing.steps[3])
  expect(await finishAction(db, guide!, { resultId: 'guide' })).toMatchObject({ id: mia.id, status: 'completed' })
  expect(await reply('leo')).toEqual([])
  expect(await runs.where('id', '=', leo.id).executeTakeFirst()).toMatchObject({ status: 'expired' })
})

test('WF-11 older workflows default to seven days and only valid edits replace them', async ({ tenant_id }) => {
  const create = { tenant_id, type: 'automation', draft_config: pricing }
  const { automationId: id } = await commit(db, create)
  const load = async () => (await readConsole(db)).automations.find((a) => a.id === id)
  expect((await load())?.draft_config.replyDays).toBe(7)
  await db
    .updateTable('automations')
    .set({ draft_config: pricing })
    .where('tenant_id', '=', tenant_id)
    .where('id', '=', id!)
    .execute()
  expect((await load())?.draft_config.replyDays).toBe(7)
  const edit = (replyDays: unknown) =>
    commit(db, { ...create, id, revision: 1, draft_config: { ...pricing, replyDays } })
  for (const value of [null, '', 0, -1, 1.5, '7', 366]) await expect(edit(value)).rejects.toThrow(InputError)
  await edit(365)
  expect(await load()).toMatchObject({ revision: 2, draft_config: { replyDays: 365 } })
})
