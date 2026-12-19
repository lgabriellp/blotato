import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DeliveryLookup, instagramGraph } from '@bloatato/core'
import { PGlite } from '@electric-sql/pglite'
import { sql } from 'kysely'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, test as base, expect } from 'vitest'
import { commit, readStudio } from '../lib/database'
import { actionPosition, interactionGroups, removeStep } from '../lib/interactions'
import { readConfig } from '../lib/legacy'
import { openStudio } from '../lib/local'
import { type Action, defaults, InputError, type Step, type Trigger, workflowIssue } from '../lib/model'
import { conflicts, newAutomation } from '../lib/review'
import {
  claimAction,
  expireWaits,
  finishAction,
  linkInstagramAccount,
  receiveEvent,
  reconcileDeliveries,
  restorePromptReceipt,
} from '../lib/runtime'
import { schema } from '../lib/schema'
import { simulate } from '../lib/simulation'
import { Editor } from '../ui/editor'
import { InteractionCards } from '../ui/interaction-cards'
import { StepInspector } from '../ui/step-inspector'
import { WorkflowCanvas } from '../ui/workflow-canvas'

const db = await openStudio()
afterAll(() => db.destroy())

const activation = '2024-05-18T11:30:00.000Z'
const legacy = {
  name: 'Pricing',
  cover: 1,
  keyword: 'pricing',
  reply: 'Sent you a DM!',
  prompt: 'Your email?',
  followUp: 'Thanks!',
  link: 'https://example.org/pricing',
}
const draft_config = readConfig(legacy)
const trigger: Trigger = { kind: 'trigger', type: 'comment.received', keyword: 'pricing' }
const reply: Action = { kind: 'action', type: 'comment.send', text: legacy.reply }
const dm: Action = { kind: 'action', type: 'dm.send', text: legacy.prompt }
const wait: Trigger = { kind: 'trigger', type: 'dm.received', containsEmail: true }
const link: Action = { kind: 'action', type: 'dm.send', text: `${legacy.followUp}\n${legacy.link}` }
const incoming: Trigger = { kind: 'trigger', type: 'dm.received' }

async function newTenant() {
  const handle = `shop_${crypto.randomUUID().slice(0, 8)}`
  const { tenant_id } = await commit(db, { type: 'tenant', name: 'Shop', handle })
  await linkInstagramAccount(db, tenant_id, `account-${tenant_id}`)
  return { tenant_id, name: 'Shop', handle }
}
const test = base.extend('tenant', { auto: true }, async () => newTenant()).concurrent

test('WF-01 a new automation requires an explicit trigger before any action', async ({ tenant }) => {
  const html = renderToStaticMarkup(
    createElement(Editor, {
      tenant,
      items: [],
      startEditing: false,
      busy: false,
      save() {},
      approve() {},
      cancel() {},
    }),
  )
  expect(html).toContain('Automation name')
  expect(html).not.toContain('Pricing guide')
  expect(html).toMatch(/<option[^>]*selected[^>]*>Select a trigger<\/option>/)
  expect(html).not.toContain('What starts this automation?')
  expect(html).toContain('<section class="interaction" aria-label="When"')
  expect(html).toContain('<aside class="inspector stack" aria-label="When"')
  expect(html).toContain('Actions')
  expect(html).toMatch(/<button[^>]*class="add-action"[^>]*disabled/)
  expect(html).not.toContain('Remove When')
  expect(html).not.toContain('Comment keyword')
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Save<\/button>/)
  expect(defaults.steps).toEqual([])
  const create = (steps: unknown[]) =>
    commit(db, {
      type: 'automation',
      tenant_id: tenant.tenant_id,
      draft_config: { ...defaults, name: 'Welcome', steps },
    })
  await expect(create(defaults.steps)).rejects.toThrow('When trigger')
  await expect(create([{ kind: 'trigger', type: null }, dm])).rejects.toThrow('Choose a trigger')
  await expect(create([{ kind: 'trigger', type: 'comment.received', keyword: '' }, reply])).rejects.toThrow(
    'comment keyword',
  )
  const saved = await create([incoming, dm])
  expect(saved.automations.find((a) => a.id === saved.automationId)?.draft_config.steps).toEqual([incoming, dm])
})

test('ACT-06 each trigger owns its ordered actions, including after insertion and removal', async ({ tenant }) => {
  const thanks: Action = { kind: 'action', type: 'dm.send', text: 'Thank you!' }
  const sequence: Step[] = [trigger, dm, wait, thanks]
  sequence.splice(actionPosition(sequence, 0), 0, reply)
  sequence.splice(actionPosition(sequence, 3), 0, link)
  expect(sequence).toEqual([trigger, reply, dm, wait, thanks, link])
  expect(interactionGroups(sequence)).toEqual([
    { source: 0, actions: [1, 2] },
    { source: 3, actions: [4, 5] },
  ])
  const html = renderToStaticMarkup(
    createElement(InteractionCards, { tenant, items: [], cover: 0, sequence, change() {} }),
  )
  const cards = html.split('<div class="source">').slice(1)
  expect(cards).toHaveLength(2)
  expect(cards[0]).not.toContain('Add trigger')
  expect(cards[1]).toMatch(/class="interaction-tools".*Add trigger.*Add action/)
  expect(cards[1]).not.toMatch(/class="add-trigger"[^>]*disabled/)
  const commentOnly = renderToStaticMarkup(
    createElement(InteractionCards, { tenant, items: [], cover: 0, sequence: [trigger, reply], change() {} }),
  )
  expect(commentOnly).not.toMatch(/class="add-trigger"[^>]*disabled/)
  for (const [i, card] of cards.entries()) {
    const [source, actions] = card.split('</section>')[0].split('<div class="responses">')
    expect(source).toContain(i ? 'DM received' : 'Comment received')
    expect(source).not.toContain('Send ')
    expect(actions.match(/class="response"/g)).toHaveLength(2)
    expect(actions).not.toContain(' received')
    expect(actions.lastIndexOf('class="add-action"')).toBeGreaterThan(actions.lastIndexOf('class="response"'))
  }
  expect(removeStep(sequence, 1)).toEqual([trigger, dm, wait, thanks, link])
  expect(removeStep(sequence, 2)).toEqual([trigger, reply])
  expect(removeStep(sequence, 3)).toEqual([trigger, reply, dm])
  expect(removeStep(sequence, 4)).toEqual([trigger, reply, dm, wait, link])
  const { automationId, automations } = await commit(db, {
    type: 'automation',
    tenant_id: tenant.tenant_id,
    draft_config: { ...draft_config, steps: sequence },
  })
  const saved = automations.find((a) => a.id === automationId)!.draft_config.steps
  expect(simulate(tenant, saved, 'pricing')).toMatchObject({ stage: 'waiting', actions: [reply, dm] })
  expect(simulate(tenant, saved, 'pricing', ['mia@example.org'])).toEqual({
    stage: 'complete',
    actions: [reply, dm, thanks, link],
  })
})

test('WF-12 finish each step before extending it and select the new action instead of its trigger', async ({
  tenant,
}) => {
  const canvas = (sequence: Step[], adding = false, selected = 0) =>
    renderToStaticMarkup(
      createElement(WorkflowCanvas, {
        sequence,
        selected,
        adding,
        issue: workflowIssue(sequence),
        cover: 0,
        select() {},
        addAction() {},
        addTrigger() {},
        remove() {},
      }),
    )
  expect(canvas([{ ...trigger, keyword: ' ' }])).toMatch(/class="add-action"[^>]*disabled/)
  expect(canvas([trigger])).not.toMatch(/class="add-action"[^>]*disabled/)
  for (const sequence of [
    [trigger, { ...reply, text: ' ' }],
    [trigger, reply, { ...dm, text: '' }],
    [{ ...trigger, keyword: '' }, reply],
  ]) {
    const html = canvas(sequence)
    expect(html).toMatch(/class="add-trigger"[^>]*disabled/)
    expect(html).toMatch(/class="add-action"[^>]*disabled/)
  }
  const sequence = [trigger, reply]
  const pending = canvas(sequence, true)
  expect(pending.match(/aria-pressed="true"/g)).toHaveLength(1)
  expect(pending).toMatch(/aria-pressed="true"[^>]*>.*<strong>New action<\/strong>/)
  const inspector = (selected: number, adding = false) =>
    renderToStaticMarkup(
      createElement(StepInspector, {
        sequence,
        selected,
        adding,
        autoFocus: true,
        cover: 0,
        change() {},
        select() {},
      }),
    )
  expect(inspector(0, true)).toMatch(/<select[^>]*autofocus/i)
  expect(inspector(2)).toMatch(/Select a trigger.*Comment received.*DM received/)
  expect(canvas(sequence, false, 2)).toContain('Select a trigger')
  const change = { type: 'automation', tenant_id: tenant.tenant_id, draft_config: { ...draft_config, steps: sequence } }
  await expect(commit(db, change)).resolves.toHaveProperty('automationId')
})

test('TRG-02 and ACT-07 require a keyword and nonblank text for a selected comment reply', async ({ tenant }) => {
  const sequence: Step[] = [
    { ...trigger, keyword: ' ' },
    { ...reply, text: ' ' },
  ]
  const fields = (selected: number) =>
    renderToStaticMarkup(createElement(StepInspector, { sequence, cover: 0, selected, change() {}, select() {} }))
  expect(fields(0)).toMatch(/Comment keyword \(required\)<input[^>]*required[^>]*aria-invalid="true"/)
  expect(fields(1)).toMatch(/Comment reply \(required\)<textarea[^>]*required[^>]*aria-invalid="true"/)
  const save = (steps: Step[]) =>
    commit(db, { type: 'automation', tenant_id: tenant.tenant_id, draft_config: { ...draft_config, steps } })
  await expect(save([sequence[0], dm])).rejects.toThrow('comment keyword')
  await expect(save([trigger, sequence[1], dm])).rejects.toThrow('Comment reply is required')
  await expect(save([trigger, dm])).resolves.toHaveProperty('automationId')
})

test('preserves automation state and comment and DM deduplication across the event_id upgrade', async ({ tenant }) => {
  const directory = await mkdtemp(join(tmpdir(), 'bloatato-test-'))
  let disk = await openStudio(directory)
  try {
    const { tenant_id } = await commit(disk, { type: 'tenant', name: tenant.name, handle: tenant.handle })
    const { automationId } = await commit(disk, { type: 'automation', tenant_id, draft_config })
    const key = { tenant_id, id: automationId!, revision: 1 }
    await commit(disk, { ...key, type: 'approve', input: 'pricing', email: 'a@example.org' })
    const active = await commit(disk, { ...key, type: 'toggle', enabled: true })
    const { enabled_at } = active.automations[0]
    expect(enabled_at).toEqual(expect.any(String))
    await linkInstagramAccount(disk, tenant_id, 'shop')
    const [run] = await receiveEvent(disk, event)
    const sameIdDM = { ...message, eventId: event.eventId }
    await receiveEvent(disk, sameIdDM)
    await sql`alter table executions rename column event_id to external_id`.execute(disk)
    await sql`alter table interactions rename column event_id to external_id`.execute(disk)
    await sql`create or replace function guard_execution() returns trigger language plpgsql as $guard$
      begin
        if new.external_id <> old.external_id then raise exception 'Cannot rewrite'; end if;
        return new;
      end
    $guard$`.execute(disk)
    await disk.destroy()
    disk = await openStudio(directory)
    const state = await readStudio(disk)
    expect(state.automations).toMatchObject([{ tenant_id, enabled_at, draft_config }])
    expect(
      await disk.selectFrom('interactions').select(['event_type', 'event_id']).orderBy('event_type').execute(),
    ).toEqual([
      { event_type: event.type, event_id: event.eventId },
      { event_type: message.type, event_id: event.eventId },
    ])
    expect(await receiveEvent(disk, event)).toEqual([])
    const claim = await claimAction(disk, actionKey(run))
    expect(claim?.recipient).toEqual({ comment_id: event.eventId })
    const resumed = await finishAction(disk, claim!, { resultId: 'ok' })
    expect(resumed?.steps[resumed.step_index]).toEqual(dm)
    const prompt = await claimAction(disk, actionKey(resumed!))
    await finishAction(disk, prompt!, { resultId: 'prompt' })
    expect(await receiveEvent(disk, sameIdDM)).toEqual([])
    expect(await receiveEvent(disk, message)).toMatchObject([{ id: run.id, event_id: event.eventId, step_index: 4 }])
  } finally {
    await disk.destroy()
    await rm(directory, { recursive: true, force: true })
  }
})

test('prevents profile deletion from removing automations', async ({ tenant }) => {
  const { tenant_id } = tenant
  const other = await newTenant()
  for (const t of [tenant, other]) await commit(db, { type: 'automation', tenant_id: t.tenant_id, draft_config })
  const edited = await commit(db, { ...tenant, type: 'tenant', name: 'Renamed' })
  expect(edited.tenants.find((t) => t.tenant_id === tenant_id)?.name).toBe('Renamed')
  await expect(commit(db, { type: 'removeTenant', tenant_id })).rejects.toThrow('cannot be deleted')
  const result = await readStudio(db)
  expect(result.tenants.some((t) => t.tenant_id === tenant_id)).toBe(true)
  expect(result.automations.some((a) => a.tenant_id === tenant_id)).toBe(true)
  expect(result.automations.some((a) => a.tenant_id === other.tenant_id)).toBe(true)
})

test('requires a completed simulation and approval before enabling each revision', async ({ tenant }) => {
  const { tenant_id } = tenant
  const result = await commit(db, { type: 'automation', tenant_id, draft_config })
  const row = result.automations.find((a) => a.tenant_id === tenant_id)!
  expect(row).toMatchObject({ archived_at: null, enabled_at: null, approved_at: null })
  const { id, revision } = row
  const enable = { type: 'toggle', id, tenant_id, revision, enabled: true } as const
  const approve = { type: 'approve' as const, id, tenant_id, revision, input: 'Pricing', emails: ['a@example.org'] }
  await expect(commit(db, { ...enable, tenant_id: (await newTenant()).tenant_id })).rejects.toThrow(
    'Automation no longer exists',
  )
  await expect(commit(db, enable)).rejects.toThrow('Approve')
  await expect(commit(db, { ...approve, input: 'hi' })).rejects.toThrow('simulation')
  await expect(commit(db, { ...approve, emails: ['invalid'] })).rejects.toThrow('simulation')
  await expect(commit(db, { ...approve, emails: ['a@example.org', 'b@example.org'] })).rejects.toThrow('simulation')
  await expect(commit(db, { ...approve, runs: [approve, approve] })).rejects.toThrow('one simulation')
  const reviewed = await commit(db, approve)
  expect(reviewed.automations.find((a) => a.id === id)).toMatchObject({
    approved_at: expect.any(String),
    enabled_at: null,
  })
  const first = await commit(db, enable)
  expect(first.automations.find((a) => a.id === id)?.enabled_at).toEqual(expect.any(String))
  const originalDate = '2024-05-18T11:30:00.000Z'
  await db
    .updateTable('automations')
    .set({ enabled_at: originalDate })
    .where('tenant_id', '=', tenant_id)
    .where('id', '=', id)
    .execute()
  const repeated = await commit(db, enable)
  expect(repeated.automations.find((a) => a.id === id)?.enabled_at).toBe(originalDate)
  const steps = [{ ...trigger, keyword: 'info' }, dm]
  await commit(db, { type: 'automation', id, tenant_id, revision, draft_config: { ...draft_config, steps } })
  expect((await readStudio(db)).automations.find((a) => a.id === id)).toMatchObject({
    enabled_at: originalDate,
    active_config: draft_config,
    revision: 2,
    approved_at: null,
    draft_config: { steps },
  })
  await expect(commit(db, approve)).rejects.toThrow('changed')
  await expect(commit(db, { ...enable, revision: 2 })).rejects.toThrow('Approve')
  const approved = await commit(db, { ...approve, revision: 2, input: 'info', emails: undefined })
  expect(approved.automations.find((a) => a.id === id)?.enabled_at).toBe(originalDate)
  const active = await commit(db, { ...enable, revision: 2 })
  const replacement = active.automations.find((a) => a.id === id)!
  expect(replacement).toMatchObject({
    active_config: replacement.draft_config,
    active_revision: 2,
    approved_at: expect.any(String),
    enabled_at: expect.any(String),
  })
  expect(replacement.enabled_at).not.toBe(originalDate)
  const off = await commit(db, { ...enable, revision: 2, enabled: false })
  expect(off.automations.find((a) => a.id === id)).toMatchObject({
    enabled_at: null,
    last_enabled_at: replacement.enabled_at,
  })
  await expect(commit(db, { type: 'removeAutomation', id, tenant_id, revision: 2 })).rejects.toThrow(InputError)
  const remove = { type: 'archiveAutomation' as const, id, tenant_id, revision: 2 }
  await expect(commit(db, { ...remove, revision: 1 })).rejects.toThrow('changed')
  await expect(commit(db, { ...remove, tenant_id: (await newTenant()).tenant_id })).rejects.toThrow('no longer exists')
  const removed = await commit(db, remove)
  expect(removed.automations.find((a) => a.id === id)).toMatchObject({
    archived_at: expect.any(String),
    enabled_at: null,
  })
  await expect(commit(db, { ...enable, revision: 2 })).rejects.toThrow('read-only')
})

test('warns about overlapping triggers and actual test matches within a tenant', async ({ tenant }) => {
  const item = newAutomation(tenant.tenant_id, draft_config)
  const other = newAutomation((await newTenant()).tenant_id, draft_config)
  const check = (keyword: string, input?: string) =>
    conflicts([item, other], tenant.tenant_id, undefined, { ...trigger, keyword }, input)
  expect(check('PRICING')).toHaveLength(1)
  expect(check('pric')).toHaveLength(1)
  expect(check('Pricing guide')).toHaveLength(1)
  expect(check('guide')).toHaveLength(0)
  expect(check('guide', 'Pricing guide')).toHaveLength(1)
  expect(conflicts([item], tenant.tenant_id, item.id, trigger)).toHaveLength(0)
  expect(conflicts([item], tenant.tenant_id, undefined, incoming)).toHaveLength(0)
})

test('competing edits preserve the enabled sequence and reject the stale writer', async ({ tenant }) => {
  const { tenant_id } = tenant
  const created = await commit(db, { type: 'automation', tenant_id, draft_config })
  const id = created.automationId!
  await commit(db, { type: 'approve', tenant_id, id, revision: 1, input: 'pricing', emails: ['a@example.org'] })
  await commit(db, { type: 'toggle', tenant_id, id, revision: 1, enabled: true })
  const edit = (keyword: string, revision: number) =>
    commit(db, { type: 'automation', tenant_id, id, revision, draft_config: readConfig({ ...legacy, keyword }) })
  const results = await Promise.allSettled([edit('new', 1), edit('another', 1)])
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  expect(results.find((r) => r.status === 'rejected')?.reason).toBeInstanceOf(InputError)
  const state = await edit('guide', 2)
  const item = state.automations.find((a) => a.id === id)!
  expect(item).toMatchObject({
    active_config: draft_config,
    enabled_at: expect.any(String),
    approved_at: null,
    revision: 3,
  })
  expect(conflicts([item], tenant_id, undefined, trigger)).toEqual([
    { name: draft_config.name, keyword: trigger.keyword, enabled: true },
  ])
})

test('rejects duplicate handles and unsafe links', async ({ tenant }) => {
  await expect(
    commit(db, { type: 'tenant', handle: `@${tenant.handle.toUpperCase()}`, name: 'Other' }),
  ).rejects.toThrow('already has a profile')
  expect(() => readConfig({ ...legacy, link: 'javascript:alert(1)' })).toThrow('link')
})

test('simulates a missed keyword, retries an invalid email, then shows the configured link', ({ tenant }) => {
  expect(simulate(tenant, draft_config.steps, 'hi')).toEqual({ stage: 'unmatched' })
  expect(simulate(tenant, draft_config.steps, 'PRICING please', ['oops'])).toEqual({
    stage: 'waiting',
    actions: [reply, dm],
    stepIndex: 3,
    replyIndex: 0,
  })
  expect(simulate(tenant, draft_config.steps, 'PRICING please', ['test@example.com'])).toMatchObject({
    stage: 'complete',
    actions: [reply, dm, link],
  })
})

test('loads a legacy conversation and saves its typed steps without changing status', async ({ tenant }) => {
  const { tenant_id } = tenant
  const id = crypto.randomUUID()
  await db
    .insertInto('automations')
    .values({
      tenant_id,
      id,
      enabled_at: activation,
      draft_config: legacy,
      revision: 1,
      approved_at: activation,
      active_config: legacy,
      active_revision: 1,
    })
    .execute()
  const saved = (await readStudio(db)).automations.find((a) => a.id === id)!
  expect(saved.enabled_at).toBe(activation)
  expect(saved.draft_config).toEqual(draft_config)
  await commit(db, { type: 'automation', tenant_id, id, revision: 1, draft_config: saved.draft_config })
  expect(
    await db.selectFrom('automations').selectAll().where('tenant_id', '=', tenant_id).executeTakeFirst(),
  ).toMatchObject({
    tenant_id,
    id,
    enabled_at: new Date(activation),
    draft_config,
    active_config: legacy,
    approved_at: null,
  })
})

const variants: [string, Step[]][] = [
  ['public reply', [trigger, reply]],
  ['private reply', [trigger, dm]],
  ['private then public reply', [trigger, dm, reply]],
  ['incoming DM', [incoming, dm, link]],
]
for (const [name, steps] of variants) {
  test(`runs ${name} without requiring an email`, async ({ tenant }) => {
    const state = await commit(db, {
      type: 'automation',
      tenant_id: tenant.tenant_id,
      draft_config: { ...draft_config, steps },
    })
    const saved = state.automations.find((a) => a.tenant_id === tenant.tenant_id)!
    expect(saved.draft_config.steps).toEqual(steps)
    expect(simulate(tenant, saved.draft_config.steps, 'PRICING')).toEqual({
      stage: 'complete',
      actions: steps.slice(1),
    })
  })
}

test('DM triggers filter both entry and later replies without starting independent workflows', async ({ tenant }) => {
  const message = 'My email is mia+test@example.org, thanks!'
  for (const invalid of [
    'No address',
    'a..b@example.com',
    'a@-example.org',
    'a@ex_ample.org',
    'a@example.org@email.com',
  ]) {
    expect(simulate(tenant, [wait, dm], invalid).stage).toBe('unmatched')
  }
  expect(simulate(tenant, [wait, dm], message).stage).toBe('complete')
  const steps = [trigger, dm, { ...wait, keyword: 'guide' }, link, incoming, dm]
  const { tenant_id } = tenant
  const saved = await commit(db, { type: 'automation', tenant_id, draft_config: { ...draft_config, steps } })
  expect(conflicts(saved.automations, tenant_id, undefined, incoming)).toEqual([])
  expect(simulate(tenant, steps, 'pricing', [message, 'yes'])).toEqual({
    stage: 'waiting',
    stepIndex: 2,
    actions: [dm],
    replyIndex: 0,
  })
  const replies = [`guide ${message}`]
  expect(simulate(tenant, steps, 'pricing', replies)).toEqual({
    stage: 'waiting',
    stepIndex: 4,
    actions: [dm, link],
    replyIndex: 1,
  })
  const approve = {
    type: 'approve',
    tenant_id,
    id: saved.automationId,
    revision: 1,
    runs: [{ input: 'pricing', replies }],
  }
  await expect(commit(db, approve)).rejects.toThrow('simulation')
  replies.push('Yes please!')
  expect(simulate(tenant, steps, 'pricing', replies)).toEqual({ stage: 'complete', actions: [dm, link, dm] })
  const result = await commit(db, approve)
  expect(result.automations.find((a) => a.id === saved.automationId)?.approved_at).toEqual(expect.any(String))
})

test('converts legacy linear graphs, including their active versions, to flat typed steps', async ({ tenant }) => {
  const { tenant_id } = tenant
  const oldTrigger = { event: 'comment.received' as const, keyword: 'pricing' }
  const fixed = {
    name: 'Pricing',
    cover: 1,
    nodes: {
      trigger: oldTrigger,
      send_comment: { after: 'trigger', text: legacy.reply },
      send_dm: { after: 'send_comment', text: legacy.prompt },
      wait_email: { after: 'send_dm' },
      send_link: { after: 'wait_email', text: legacy.followUp, link: legacy.link },
    },
  }
  const graph = {
    name: 'Pricing',
    cover: 1,
    flows: [
      {
        trigger: oldTrigger,
        actions: [
          { id: 'a', after: 'trigger', type: 'send_comment' as const, text: reply.text },
          { id: 'b', after: 'a', type: 'send_dm' as const, text: dm.text, reply: { id: 'r', containsEmail: true } },
          { id: 'c', after: 'r', type: 'send_dm' as const, text: link.text },
        ],
      },
    ],
  }
  await db
    .insertInto('automations')
    .values({
      tenant_id,
      id: crypto.randomUUID(),
      enabled_at: activation,
      draft_config: graph,
      revision: 2,
      approved_at: null,
      active_config: fixed,
      active_revision: 1,
    })
    .execute()
  const row = (await readStudio(db)).automations.find((a) => a.tenant_id === tenant_id)!
  expect(row.draft_config).toEqual({
    name: 'Pricing',
    cover: 1,
    maxStarts: null,
    replyDays: 7,
    steps: [trigger, reply, dm, wait, link],
  })
  expect(row.active_config).toEqual(row.draft_config)
  const saved = await commit(db, { type: 'automation', tenant_id, draft_config: graph })
  expect(saved.automations.find((a) => a.id === saved.automationId)?.draft_config).toEqual(row.draft_config)
})

test('preserves older branches for repair and blocks implicit approval or activation', async ({ tenant }) => {
  const { tenant_id } = tenant
  const start = { event: 'comment.received' as const, keyword: 'pricing' }
  const publicReply = { id: 'a', after: 'trigger', type: 'send_comment' as const, text: reply.text }
  const prompt = { id: 'b', after: 'trigger', type: 'send_dm' as const, text: dm.text }
  for (const flows of [
    [{ trigger: start, actions: [publicReply, prompt] }],
    [
      { trigger: start, actions: [publicReply] },
      { trigger: start, actions: [prompt] },
    ],
  ]) {
    const old = { name: 'Pricing', cover: 1, flows }
    await expect(commit(db, { type: 'automation', tenant_id, draft_config: old })).rejects.toThrow(InputError)
    const key = { tenant_id, id: crypto.randomUUID(), revision: 1 }
    await db
      .insertInto('automations')
      .values({
        ...key,
        draft_config: old,
        approved_at: activation,
        enabled_at: activation,
        active_config: old,
        active_revision: 1,
      })
      .execute()
    const off = await commit(db, { ...key, type: 'toggle', enabled: false })
    const stored = off.automations.find((a) => a.id === key.id)!
    expect(stored.draft_config.repair).toEqual([
      [trigger, reply],
      [trigger, dm],
    ])
    await expect(commit(db, { ...key, type: 'approve', input: 'pricing' })).rejects.toThrow(InputError)
    await expect(commit(db, { ...key, type: 'toggle', enabled: true })).rejects.toThrow(InputError)
    const saved = await commit(db, {
      ...key,
      type: 'automation',
      draft_config: { ...draft_config, steps: stored.draft_config.repair![1] },
    })
    expect(saved.automations.find((a) => a.id === key.id)).toMatchObject({
      revision: 2,
      approved_at: null,
      draft_config: { steps: [trigger, dm] },
    })
  }
})

test('rejects invalid ordering, mixed step shapes, incompatible tasks and legacy connections', async ({ tenant }) => {
  for (const steps of [
    [],
    [reply],
    [trigger],
    [trigger, wait, dm],
    [trigger, reply, wait, trigger, dm],
    [trigger, dm, trigger, dm, link],
    [incoming, reply],
    [trigger, dm, dm],
    [trigger, dm, reply, dm],
    [trigger, dm, wait],
    [{ ...trigger, containsEmail: true }, reply],
    [trigger, { ...reply, kind: 'trigger' }],
    [trigger, { kind: 'action', type: 'dm.received', text: 'Hello' }],
    [trigger, { ...dm, type: 'spam' }],
    [trigger, { ...dm, text: ' ' }],
    [trigger, { ...dm, text: 'x'.repeat(2550) }],
    [trigger, { ...dm, after: 'trigger' }],
    [trigger, { ...dm, reply: wait }],
    [trigger, { type: 'dm.send', text: 'Hello' }],
  ]) {
    await expect(
      commit(db, { type: 'automation', tenant_id: tenant.tenant_id, draft_config: { ...draft_config, steps } }),
    ).rejects.toThrow(InputError)
  }
  const action = { type: 'send_dm', id: 'a', after: 'trigger', text: 'Hi' }
  for (const actions of [[action, action], [{ ...action, after: 'a' }], [{ ...action, after: 'missing' }]]) {
    const nodes = { trigger: { event: 'message.received' }, actions }
    await expect(
      commit(db, { type: 'automation', tenant_id: tenant.tenant_id, draft_config: { name: 'Old', cover: 1, nodes } }),
    ).rejects.toThrow(InputError)
  }
})

test('rejects malformed API payloads without changing a saved workflow', async ({ tenant }) => {
  const { tenant_id } = tenant
  const saved = await commit(db, { type: 'automation', tenant_id, draft_config })
  const key = { tenant_id, id: saved.automationId, revision: 1 }
  for (const payload of [
    null,
    {},
    { ...key, type: 'toggle', enabled: 'false' },
    { ...key, type: 'removeAutomation', revision: undefined },
    { ...key, type: 'approve', runs: [{ input: 'pricing', replies: 'mia@example.org' }] },
    { ...key, type: 'automation', draft_config: { ...draft_config, steps: [trigger, null] } },
    {
      ...key,
      type: 'automation',
      draft_config: { ...draft_config, steps: [trigger, { ...reply, text: 'x'.repeat(501) }] },
    },
  ])
    await expect(commit(db, payload)).rejects.toThrow(InputError)
  expect((await readStudio(db)).automations.find((a) => a.id === key.id)).toMatchObject({
    ...key,
    draft_config,
    approved_at: null,
  })
})

test('requires actions on the entry trigger and every DM reply before saving, approving or enabling', async ({
  tenant,
}) => {
  const { tenant_id } = tenant
  const saved = await commit(db, { type: 'automation', tenant_id, draft_config })
  const key = { tenant_id, id: saved.automationId!, revision: 1 }
  for (const steps of [[trigger], [trigger, reply, dm, wait]]) {
    const incomplete = { ...draft_config, steps }
    const create = { type: 'automation' as const, tenant_id, draft_config: incomplete }
    await expect(commit(db, create)).rejects.toThrow('at least one action')
    await expect(commit(db, { ...create, ...key })).rejects.toThrow('at least one action')

    const stored = { ...key, id: crypto.randomUUID() }
    await db
      .insertInto('automations')
      .values({
        ...stored,
        draft_config: incomplete,
        approved_at: activation,
        enabled_at: null,
        active_config: null,
        active_revision: null,
      })
      .execute()
    await expect(commit(db, { ...stored, type: 'approve', input: 'pricing' })).rejects.toThrow('at least one action')
    await expect(commit(db, { ...stored, type: 'toggle', enabled: true })).rejects.toThrow('at least one action')
  }
  expect((await readStudio(db)).automations.find((a) => a.id === key.id)).toMatchObject({ ...key, draft_config })
})

test('rejects invalid profile fields, automation fields and missing records', async ({ tenant }) => {
  const { tenant_id } = tenant
  const profile = { ...tenant, type: 'tenant' as const }
  for (const handle of ['.', 'a..b', '.abc', 'name.', 'a b', 'a'.repeat(31)]) {
    await expect(commit(db, { ...profile, handle })).rejects.toThrow('handle')
  }
  await expect(commit(db, { ...profile, name: '  ' })).rejects.toThrow('Profile name')
  const create = { type: 'automation' as const, tenant_id, draft_config }
  for (const fields of [
    { name: ' ' },
    { name: 'a'.repeat(81) },
    { name: 'foo\0bar' },
    { cover: -1 },
    { replyDays: 0 },
    { replyDays: 366 },
    { replyDays: 1.5 },
    { maxStarts: 0 },
    { maxStarts: -1 },
    { maxStarts: 1.5 },
    { maxStarts: '1' },
    { steps: [{ ...trigger, keyword: ' ' }, reply] },
  ]) {
    await expect(commit(db, { ...create, draft_config: { ...draft_config, ...fields } })).rejects.toThrow(InputError)
  }
  await expect(commit(db, { ...create, revision: 1 })).rejects.toThrow('Missing automation ID')
  const remove = { type: 'removeTenant' as const, tenant_id }
  await commit(db, remove)
  for (const change of [remove, profile, create])
    await expect(commit(db, change)).rejects.toThrow('Profile no longer exists')
})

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

test('unmatched events do not prevent removal of a profile without automations', async ({ tenant }) => {
  const { tenant_id } = tenant
  expect(await receive(tenant_id, event)).toEqual([])
  await commit(db, { type: 'removeTenant', tenant_id })
  expect(await db.selectFrom('interactions').selectAll().where('tenant_id', '=', tenant_id).execute()).toEqual([])
})

function actionKey(run: { tenant_id: string; id: string; step_index: number }) {
  return { tenant_id: run.tenant_id, execution_id: run.id, step_index: run.step_index }
}
async function enable(tenant_id: string, steps = draft_config.steps, maxStarts: number | null = null) {
  const { automationId } = await commit(db, {
    type: 'automation',
    tenant_id,
    draft_config: { ...draft_config, steps, maxStarts },
  })
  const key = { tenant_id, id: automationId!, revision: 1 }
  const replies = steps
    .slice(1)
    .filter((s) => s.kind === 'trigger')
    .map((s) => (s.type === 'comment.received' ? s.keyword : message.text))
  await commit(db, { ...key, type: 'approve', runs: [{ input: 'pricing', replies }] })
  await commit(db, { ...key, type: 'toggle', enabled: true })
  return key
}

test('TRG-14 a public reply can wait for a DM, then a second comment owns both of its responses', async ({
  tenant,
}) => {
  const { tenant_id } = tenant
  const next: Trigger = { ...trigger, keyword: 'guide' }
  const sequence = [
    trigger,
    { ...reply, text: 'DM your email' },
    wait,
    { ...dm, text: 'Comment guide for your link' },
    next,
    reply,
    link,
  ]
  expect(simulate(tenant, sequence, 'pricing', [message.text, 'wrong'])).toMatchObject({
    stage: 'waiting',
    stepIndex: 4,
  })
  expect(simulate(tenant, sequence, 'pricing', [message.text, 'guide'])).toMatchObject({ stage: 'complete' })
  await enable(tenant_id, sequence)
  const [run] = await receive(tenant_id, event)
  const first = (await claimAction(db, actionKey(run)))!
  expect(first.recipient).toEqual({ comment_id: event.eventId })
  await finishAction(db, first, { resultId: 'public' })
  const [resumed] = await receive(tenant_id, message)
  const second = (await claimAction(db, actionKey(resumed)))!
  expect(second.recipient).toEqual({ id: message.contactId })
  await finishAction(db, second, { resultId: 'private' })
  const followUp = { ...event, eventId: 'second-comment', text: 'Guide please', occurredAt: Date.now() }
  expect(await receive(tenant_id, { ...followUp, eventId: 'wrong', text: 'unrelated' })).toEqual([])
  expect(await receive(tenant_id, { ...followUp, eventId: 'stale', occurredAt: event.occurredAt })).toEqual([])
  const [continued] = await receive(tenant_id, followUp)
  expect(continued).toMatchObject({ id: run.id, event_id: event.eventId, last_comment_id: followUp.eventId })
  expect(await receive(tenant_id, followUp)).toEqual([])
  const third = (await claimAction(db, actionKey(continued)))!
  expect(third.recipient).toEqual({ comment_id: followUp.eventId })
  const sent = (await finishAction(db, third, { resultId: 'next-public' }))!
  const final = (await claimAction(db, actionKey(sent)))!
  expect(final.recipient).toEqual({ comment_id: followUp.eventId })
  expect(await finishAction(db, final, { resultId: 'guide' })).toMatchObject({ status: 'completed' })
})

test('omitting the start limit saves unlimited starts', async ({ tenant }) => {
  const { tenant_id } = tenant
  const { name, cover, steps } = draft_config
  const saved = await commit(db, { type: 'automation', tenant_id, draft_config: { name, cover, steps } })
  expect(saved.automations.find((a) => a.id === saved.automationId)?.draft_config.maxStarts).toBeNull()
})

test('unlimited starts are sequential and a denied interaction stays consumed', async ({ tenant }) => {
  const { tenant_id } = tenant
  await enable(tenant_id, [trigger, reply])
  const inputs = [event, { ...event, eventId: 'concurrent' }]
  const started = (await Promise.all(inputs.map((input) => receive(tenant_id, input)))).flat()
  expect(started).toHaveLength(1)
  const [run] = started
  const denied = inputs.find((input) => input.eventId !== run.event_id)!
  const history = await db.selectFrom('interactions').selectAll().where('tenant_id', '=', tenant_id).execute()
  expect(history).toHaveLength(2)
  expect(history.find((row) => row.event_id === denied.eventId)).toMatchObject({
    contact_id: event.contactId,
    denied_reason: 'conversation_active',
  })
  await expect(
    db
      .insertInto('executions')
      .values({ ...run, id: crypto.randomUUID(), event_id: denied.eventId })
      .execute(),
  ).rejects.toMatchObject({ constraint: 'one_active_conversation' })
  await finishAction(db, (await claimAction(db, actionKey(run)))!, { resultId: 'sent' })
  expect(await receive(tenant_id, denied)).toEqual([])
  expect(await receive(tenant_id, { ...event, eventId: 'again' })).toHaveLength(1)
})

test('only the earliest enabled match can start, even if its limit is exhausted', async ({ tenant }) => {
  const { tenant_id } = tenant
  const later = await enable(tenant_id, [trigger, dm])
  const first = await enable(tenant_id, [trigger, reply], 1)
  await db.updateTable('automations').set({ enabled_at: activation }).where('id', '=', first.id).execute()
  const runs = await receive(tenant_id, event)
  expect(runs).toMatchObject([{ automation_id: first.id }])
  await finishAction(db, (await claimAction(db, actionKey(runs[0])))!, { resultId: 'sent' })
  expect(await receive(tenant_id, { ...event, eventId: 'again' })).toEqual([])
  expect(
    await db
      .selectFrom('interactions')
      .select('denied_reason')
      .where('tenant_id', '=', tenant_id)
      .where('event_id', '=', 'again')
      .executeTakeFirst(),
  ).toEqual({ denied_reason: 'start_limit' })
  expect(await receive(tenant_id, { ...event, eventId: 'another', contactId: 'leo' })).toMatchObject([
    { automation_id: first.id },
  ])
  await commit(db, { ...first, type: 'toggle', enabled: false })
  expect(await receive(tenant_id, { ...event, eventId: 'fresh' })).toMatchObject([{ automation_id: later.id }])
})

test('a start counts once across retries, cancellations and revisions until the limit is cleared', async ({
  tenant,
}) => {
  const { tenant_id } = tenant
  const steps = [trigger, reply]
  const key = await enable(tenant_id, steps, 2)
  const [run] = await receive(tenant_id, event)
  expect(await receive(tenant_id, { ...event, eventId: 'busy' })).toEqual([])
  for (const error of ['transient', 'permanent'] as const) {
    await finishAction(db, (await claimAction(db, actionKey(run)))!, { error })
  }
  expect(await receive(tenant_id, { ...event, eventId: 'second' })).toHaveLength(1)
  await commit(db, { ...key, type: 'toggle', enabled: false })
  for (const [revision, maxStarts] of [
    [2, 2],
    [3, null],
  ] as const) {
    await commit(db, {
      ...key,
      revision: revision - 1,
      type: 'automation',
      draft_config: { ...draft_config, steps, maxStarts },
    })
    await commit(db, { ...key, revision, type: 'approve', input: 'pricing' })
    await commit(db, { ...key, revision, type: 'toggle', enabled: true })
    expect(await receive(tenant_id, { ...event, eventId: `revision-${revision}` })).toHaveLength(
      maxStarts === null ? 1 : 0,
    )
  }
})

test('one immutable action per pending step, with no duplicate claims, completions or execution replay', async ({
  tenant,
}) => {
  const { tenant_id } = tenant
  const key = await enable(tenant_id)
  const [run] = await receive(tenant_id, event)
  const first = actionKey(run)
  await expect(
    db
      .updateTable('executions')
      .set({ steps: [trigger, link] })
      .where('id', '=', run.id)
      .execute(),
  ).rejects.toThrow('rewrite')
  expect(await claimAction(db, { ...first, step_index: 2 })).toBeUndefined()
  expect(await claimAction(db, { ...first, tenant_id: crypto.randomUUID() })).toBeUndefined()
  const claims = (await Promise.all([claimAction(db, first), claimAction(db, first)])).filter(Boolean)
  expect(claims).toHaveLength(1)
  const complete = () => finishAction(db, claims[0]!, { resultId: 'public' })
  const results = (await Promise.all([complete(), complete()])).filter(Boolean)
  expect(results).toHaveLength(1)
  const second = actionKey(results[0]!)
  await commit(db, { ...key, type: 'automation', draft_config: { ...draft_config, steps: [trigger, link] } })
  const prompt = (await claimAction(db, second))!
  expect(prompt).toMatchObject({ step: dm, recipient: { comment_id: 'c' }, attempts: 1 })
  await finishAction(db, prompt, { error: 'transient' })
  const retry = (await claimAction(db, second))!
  expect(retry).toMatchObject({ step: dm, recipient: { comment_id: 'c' }, attempts: 2 })
  await expect(receive(tenant_id, message)).rejects.toThrow('Defer')
  expect(await finishAction(db, prompt, { resultId: 'stale' })).toBeUndefined()
  expect(await finishAction(db, retry, { resultId: 'private' })).toMatchObject({ status: 'waiting', step_index: 3 })
  const [resumed] = await receive(tenant_id, { ...message, replyTo: 'private' })
  expect(resumed).toMatchObject({ id: run.id, step_index: 4 })
  const last = (await claimAction(db, actionKey(resumed)))!
  expect(last).toMatchObject({ step: link, recipient: { id: 'mia' } })
  expect(await finishAction(db, last, { resultId: 'link' })).toMatchObject({ status: 'completed', step_index: 5 })
  await expect(
    db.updateTable('executions').set({ status: 'running', step_index: 1 }).where('id', '=', run.id).execute(),
  ).rejects.toThrow('replay')
  expect(await receive(tenant_id, event)).toEqual([])
  expect(await receive(tenant_id, message)).toEqual([])
  expect(await claimAction(db, first)).toBeUndefined()
  expect(await db.selectFrom('actions').selectAll().where('tenant_id', '=', tenant_id).execute()).toHaveLength(3)
})

async function waitForReply(tenant_id: string) {
  const [run] = await receive(tenant_id, event)
  const claim = (await claimAction(db, actionKey(run)))!
  const waiting = await finishAction(db, claim, { resultId: 'prompt' })
  expect(waiting).toMatchObject({ status: 'waiting', step_index: 2, expires_at: expect.any(Date) })
  return waiting!
}

test('a pending reply owns the DM, even when invalid, duplicated or also matching an entry trigger', async ({
  tenant,
}) => {
  const { tenant_id } = tenant
  await enable(tenant_id, [trigger, dm, wait, link])
  const direct = await enable(tenant_id, [incoming, dm])
  const run = await waitForReply(tenant_id)
  const other = { ...event, eventId: 'other' }
  expect(await receive(tenant_id, other)).toEqual([])
  expect(await receive(tenant_id, { ...message, eventId: 'invalid', text: 'not email' })).toEqual([])
  expect(await receive(tenant_id, { ...message, eventId: 'unrelated', replyTo: 'different' })).toEqual([])
  expect(await db.selectFrom('executions').selectAll().where('id', '=', run.id).executeTakeFirst()).toEqual(run)
  const delivered = await Promise.all([receive(tenant_id, message), receive(tenant_id, message)])
  expect(delivered.flat()).toMatchObject([{ id: run.id, step_index: 3 }])
  expect(await receive(tenant_id, message)).toEqual([])
  expect(await receive(tenant_id, { ...message, eventId: 'busy' })).toEqual([])
  const last = (await claimAction(db, actionKey(delivered.flat()[0])))!
  await finishAction(db, last, { resultId: 'link' })
  expect(await receive(tenant_id, other)).toEqual([])
  const history = await db.selectFrom('interactions').selectAll().where('tenant_id', '=', tenant_id).execute()
  expect(history).toHaveLength(6)
  expect(JSON.stringify(history)).not.toContain(message.text)
  expect(await receive(tenant_id, { ...message, eventId: 'fresh' })).toMatchObject([{ automation_id: direct.id }])
})

test('waits expire permanently and a later input cannot restart the execution', async ({ tenant }) => {
  const { tenant_id } = tenant
  await enable(tenant_id, [trigger, dm, wait, link])
  const run = await waitForReply(tenant_id)
  expect(run.expires_at!.getTime() - Date.now()).toBeCloseTo(7 * 86400000, -4)
  await db
    .updateTable('executions')
    .set({ expires_at: new Date(0) })
    .where('id', '=', run.id)
    .execute()
  expect(await receive(tenant_id, message)).toEqual([])
  expect(await receive(tenant_id, event)).toEqual([])
  expect(await db.selectFrom('executions').select('status').where('id', '=', run.id).executeTakeFirst()).toEqual({
    status: 'expired',
  })
})

test('only confirmed transient failures retry, at most three times on the same action', async ({ tenant }) => {
  const { tenant_id } = tenant
  await enable(tenant_id, [trigger, reply])
  for (const error of ['transient', 'permanent', 'unknown'] as const) {
    const [run] = await receive(tenant_id, { ...event, eventId: error })
    const key = actionKey(run)
    const attempts = error === 'transient' ? 4 : 1
    let firstAttempt: Date | null = null
    for (let i = 1; i <= attempts; i++) {
      const claim = (await claimAction(db, key))!
      expect(claim.attempts).toBe(i)
      expect(claim.attempted_at).toBeInstanceOf(Date)
      firstAttempt ??= claim.attempted_at
      expect(claim.attempted_at).toEqual(firstAttempt)
      expect(claim.retried_at).toEqual(i === 1 ? null : expect.any(Date))
      const result = await finishAction(db, claim, { error })
      expect(result?.status).toBe(i === attempts && error !== 'unknown' ? 'failed' : 'running')
      expect(await finishAction(db, claim, { resultId: 'late' })).toBeUndefined()
    }
    expect(await claimAction(db, key)).toBeUndefined()
    expect(await receive(tenant_id, { ...event, eventId: error })).toEqual([])
    const records = await db.selectFrom('actions').selectAll().where('execution_id', '=', run.id).execute()
    expect(records).toMatchObject([{ attempts, status: error === 'unknown' ? 'unknown' : 'failed' }])
  }
})

for (const operation of ['disable', 'archive'] as const) {
  test(`${operation} stops pending, in-flight and waiting conversations and prevents replay`, async ({ tenant }) => {
    const { tenant_id } = tenant
    const key = await enable(tenant_id, [trigger, dm, wait, link])
    const waiting = await waitForReply(tenant_id)
    const [pending] = await receive(tenant_id, { ...event, eventId: 'pending', contactId: 'jay' })
    const [active] = await receive(tenant_id, { ...event, eventId: 'active', contactId: 'leo' })
    const sending = (await claimAction(db, actionKey(active)))!
    expect(sending).toBeDefined()
    const change =
      operation === 'archive' ? { ...key, type: 'archiveAutomation' } : { ...key, type: 'toggle', enabled: false }
    const result = await commit(db, change)
    expect(await receive(tenant_id, { ...event, eventId: 'disabled' })).toEqual([])
    if (operation === 'disable') {
      await commit(db, { ...key, type: 'toggle', enabled: true })
    } else {
      expect(conflicts(result.automations, tenant_id, undefined, trigger)).toEqual([])
      await expect(commit(db, { ...key, type: 'automation', draft_config })).rejects.toThrow('read-only')
      await expect(commit(db, { ...key, type: 'toggle', enabled: true })).rejects.toThrow('read-only')
      await expect(commit(db, { type: 'removeTenant', tenant_id })).rejects.toThrow('cannot be deleted')
      await expect(db.deleteFrom('automations').where('id', '=', key.id).execute()).rejects.toThrow('Archive')
    }
    expect(await receive(tenant_id, event)).toEqual([])
    expect(await receive(tenant_id, { ...event, eventId: 'disabled' })).toEqual([])
    expect(await receive(tenant_id, message)).toEqual([])
    expect(await claimAction(db, actionKey(pending))).toBeUndefined()
    expect(await finishAction(db, sending, { resultId: 'late' })).toBeUndefined()
    const runs = await db.selectFrom('executions').selectAll().where('tenant_id', '=', tenant_id).execute()
    expect(runs).toHaveLength(3)
    expect(runs.every((r) => r.status === 'cancelled' && !r.expires_at)).toBe(true)
    expect(runs.find((r) => r.id === waiting.id)?.step_index).toBe(2)
    expect(await receive(tenant_id, { ...event, eventId: 'new' })).toHaveLength(operation === 'disable' ? 1 : 0)
  })
}

test('routes verified accounts independently of handles and prevents reassignment', async ({ tenant }) => {
  const { tenant_id } = tenant
  await enable(tenant_id)
  await expect(receiveEvent(db, event)).rejects.toThrow('not linked')
  for (const instagram_account_id of ['other-account', null]) {
    await expect(
      db.updateTable('tenants').set({ instagram_account_id }).where('tenant_id', '=', tenant_id).execute(),
    ).rejects.toMatchObject({ code: '23514' })
  }
  await expect(linkInstagramAccount(db, tenant_id, 'another')).rejects.toThrow('already linked')
  const { tenant_id: other } = await commit(db, { type: 'tenant', handle: 'unlinked', name: 'Other' })
  await expect(linkInstagramAccount(db, other, `account-${tenant_id}`)).rejects.toMatchObject({ code: '23505' })
  await commit(db, { type: 'tenant', tenant_id, name: 'Changed', handle: 'new_handle' })
  expect(await receive(tenant_id, event)).toMatchObject([{ tenant_id }])
})

test('schema enforces ownership, a single wait, lifecycle constraints and delivery bounds', async ({ tenant }) => {
  const { tenant_id } = tenant
  const key = await enable(tenant_id, [trigger, dm, wait, link])
  const run = await waitForReply(tenant_id)
  const copy = { ...run, id: crypto.randomUUID(), event_id: 'another' }
  await expect(db.insertInto('executions').values(copy).execute()).rejects.toMatchObject({
    code: '23505',
    constraint: 'one_active_conversation',
  })
  await expect(
    db
      .insertInto('executions')
      .values({ ...copy, contact_id: 'other' })
      .execute(),
  ).rejects.toMatchObject({ code: '23503', constraint: 'originating_interaction' })
  await expect(
    db
      .insertInto('interactions')
      .values({ tenant_id, event_id: 'bad', event_type: sql<never>`'message.received'`, occurred_at: null })
      .execute(),
  ).rejects.toMatchObject({ code: '23514' })
  const other = await newTenant()
  await expect(
    db
      .insertInto('executions')
      .values({ ...copy, tenant_id: other.tenant_id })
      .execute(),
  ).rejects.toMatchObject({ code: '23503', constraint: 'execution_automation' })
  for (const change of [
    { expires_at: null },
    { step_index: 3 },
    { status: 'completed' as const },
    { status: sql<never>`'bad'` },
  ]) {
    await expect(db.updateTable('executions').set(change).where('id', '=', run.id).execute()).rejects.toMatchObject({
      code: '23514',
    })
  }
  for (const change of [
    { attempts: -1 },
    { attempts: 5 },
    { step_index: -1 },
    { status: sql<never>`'bad'` },
    { result_id: ' ' },
  ]) {
    await expect(
      db.updateTable('actions').set(change).where('execution_id', '=', run.id).execute(),
    ).rejects.toMatchObject({ code: '23514' })
  }
  const delivery = {
    tenant_id,
    execution_id: run.id,
    step_index: 3,
    status: 'pending' as const,
    attempts: 0,
    result_id: null,
  }
  for (const invalid of [
    { step_index: 0 },
    { step_index: 2 },
    { step_index: 99 },
    { attempts: 4 },
    { result_id: 'impossible' },
    { status: 'sending' as const },
    { status: 'accepted' as const, result_id: 'impossible' },
  ]) {
    await expect(
      db
        .insertInto('actions')
        .values({ ...delivery, ...invalid })
        .execute(),
    ).rejects.toMatchObject({ code: '23514' })
  }
  await expect(
    db.updateTable('automations').set({ archived_at: activation }).where('id', '=', key.id).execute(),
  ).rejects.toMatchObject({ code: '23514' })
  const result = await db.selectFrom('executions').selectAll().where('id', '=', run.id).executeTakeFirstOrThrow()
  expect(result.status).toBe('waiting')
  const tables = await sql<{
    table_name: string
    columns: string[]
  }>`select table_name, array_agg(column_name::text) as columns
    from information_schema.columns where table_schema='public' group by table_name order by table_name`.execute(db)
  expect(tables.rows.map((t) => t.table_name)).toEqual([
    'actions',
    'automations',
    'dead_letters',
    'executions',
    'interactions',
    'tenants',
  ])
  for (const table of tables.rows) expect(table.columns).toEqual(expect.arrayContaining(['created_at', 'updated_at']))
  for (const { columns } of tables.rows) {
    for (const obsolete of [
      'account_id',
      'sender_id',
      'config',
      'last_attempt_at',
      'receipt',
      'cursor',
      'wait_until',
      'state',
    ]) {
      expect(columns).not.toContain(obsolete)
    }
  }
  const indexes = await sql<{
    indexname: string
  }>`select indexname from pg_indexes where tablename='executions'`.execute(db)
  expect(indexes.rows.map((r) => r.indexname)).toEqual(
    expect.arrayContaining(['one_active_conversation', 'execution_expiration', 'active_automation_executions']),
  )
})

test('expiration closes in-flight work without guessing delivery or accepting late receipts', async ({ tenant }) => {
  const { tenant_id } = tenant
  await enable(tenant_id, [trigger, dm, wait, link])
  const [run] = await receive(tenant_id, event)
  const claim = (await claimAction(db, actionKey(run)))!
  await db
    .updateTable('executions')
    .set({ expires_at: new Date(0) })
    .where('id', '=', run.id)
    .execute()
  await expireWaits(db, tenant_id)
  const closed = await db.selectFrom('executions').selectAll().where('id', '=', run.id).executeTakeFirstOrThrow()
  expect(closed).toMatchObject({
    created_at: run.created_at,
    status: 'expired',
    finished_at: expect.any(Date),
    expires_at: null,
  })
  expect(closed.updated_at.getTime()).toBeGreaterThan(run.created_at.getTime())
  expect(await db.selectFrom('actions').select('status').where('execution_id', '=', run.id).executeTakeFirst()).toEqual(
    { status: 'unknown' },
  )
  expect(await finishAction(db, claim, { resultId: 'late' })).toBeUndefined()
  expect(await claimAction(db, actionKey(run))).toBeUndefined()
})

test('upgrades boolean flags, active drafts and legacy waits without replaying deliveries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bloatato-upgrade-'))
  const tenant_id = crypto.randomUUID(),
    id = crypto.randomUUID()
  const old = new PGlite(directory)
  try {
    await old.exec(`
      create table tenants (tenant_id uuid primary key, name text, handle text unique);
      create table automations (tenant_id uuid references tenants on delete cascade, id uuid, config jsonb,
        enabled boolean, approved boolean, archived boolean, previous jsonb, enabled_at timestamptz,
        primary key (tenant_id,id));
      create table executions (tenant_id uuid references tenants, id uuid, automation_id uuid,
        account_id text, sender_id text, event_type text, external_id text, steps jsonb, cursor integer,
        primary key (tenant_id,id), unique(tenant_id,automation_id,account_id,event_type,external_id));
    `)
    await old.query("insert into tenants values ($1, 'Shop', 'shop')", [tenant_id])
    await old.query(
      `insert into automations values
      ($1,$2,$3,true,false,false,$4,$5),($1,gen_random_uuid(),$4,false,true,false,null,$5),
      ($1,gen_random_uuid(),$4,false,true,true,null,$5)`,
      [
        tenant_id,
        id,
        JSON.stringify({ ...draft_config, steps: [incoming, dm] }),
        JSON.stringify(draft_config),
        activation,
      ],
    )
    await old.query(
      `insert into executions
      select $1,gen_random_uuid(),$2,'shop',sender,'comment.received',ext,$3,position
      from (values ('mia','c',3),('leo','one',3),('leo','two',3),('jay','send',1),('jay','extra',1)) x(sender,ext,position)`,
      [tenant_id, id, JSON.stringify(draft_config.steps)],
    )
  } finally {
    await old.close()
  }
  const disk = await openStudio(directory)
  try {
    const { automations } = await readStudio(disk)
    expect(automations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id, active_config: draft_config, enabled_at: activation, approved_at: null }),
        expect.objectContaining({
          enabled_at: null,
          approved_at: expect.any(String),
          archived_at: null,
          last_enabled_at: activation,
        }),
        expect.objectContaining({ enabled_at: null, archived_at: expect.any(String) }),
      ]),
    )
    const raw = await disk.selectFrom('automations').selectAll().executeTakeFirstOrThrow()
    for (const oldName of ['enabled', 'archived', 'approved', 'previous']) expect(raw).not.toHaveProperty(oldName)
    const runs = await disk.selectFrom('executions').selectAll().execute()
    expect(runs.filter((r) => r.contact_id === 'leo' && r.status === 'cancelled')).toHaveLength(2)
    const jay = runs.filter((r) => r.contact_id === 'jay').sort((a, b) => a.id.localeCompare(b.id))
    expect(jay.map((r) => r.status)).toEqual(['running', 'cancelled'])
    expect(await claimAction(disk, actionKey(jay[0]))).toBeUndefined()
    const waiting = runs.find((r) => r.contact_id === 'mia')!
    const explicit = { ...message, replyTo: 'verified' }
    await expect(receiveEvent(disk, explicit)).rejects.toThrow('Missing legacy prompt receipt')
    await restorePromptReceipt(disk, { ...actionKey(waiting), step_index: 2 }, 'verified')
    expect(await receiveEvent(disk, explicit)).toMatchObject([{ id: waiting.id, step_index: 4 }])
    expect(await receiveEvent(disk, event)).toEqual([])
    expect(await receiveEvent(disk, { ...event, eventId: 'busy' })).toEqual([])
    expect(await receiveEvent(disk, { ...event, eventId: 'fresh', contactId: 'leo' })).toMatchObject([
      { steps: draft_config.steps },
    ])
    await expect(commit(disk, { type: 'removeTenant', tenant_id })).rejects.toThrow('cannot be deleted')
  } finally {
    await disk.destroy()
    await rm(directory, { recursive: true, force: true })
  }
})

test('a delayed DM cannot answer a newer prompt or start an overlapping automation', async ({ tenant }) => {
  const { tenant_id } = tenant
  await enable(tenant_id, [trigger, dm, wait, link])
  await enable(tenant_id, [incoming, dm])
  const run = await waitForReply(tenant_id)
  const old = { ...message, occurredAt: Date.now() - 60000 }
  expect(await receive(tenant_id, old)).toEqual([])
  expect(await receive(tenant_id, { ...old, replyTo: 'prompt', eventId: 'old-thread' })).toEqual([])
  await expect(receive(tenant_id, { ...message, replyTo: ' ', eventId: 'bad' })).rejects.toThrow('Invalid DM')
  const rows = await db.selectFrom('interactions').selectAll().where('tenant_id', '=', tenant_id).execute()
  expect(rows).toHaveLength(3)
  expect(rows.find((r) => r.event_id === old.eventId)).toMatchObject({
    event_type: 'dm.received',
    occurred_at: new Date(old.occurredAt),
  })
  expect(await receive(tenant_id, message)).toEqual([])
  expect(await receive(tenant_id, { ...message, eventId: 'current' })).toMatchObject([{ id: run.id, step_index: 3 }])
})

test('ENA-09 replacing a version preserves open conversations until disabling cancels both versions', async ({
  tenant,
}) => {
  const { tenant_id } = tenant
  const first = await enable(tenant_id, [trigger, { ...dm, text: "What's your email?" }, wait, link])
  const mia = await waitForReply(tenant_id)
  const question = { ...dm, text: 'Which email should we use?' }
  await commit(db, {
    ...first,
    type: 'automation',
    draft_config: { ...draft_config, steps: [trigger, question, wait, link] },
  })
  const next = { ...first, revision: 2 }
  await commit(db, { ...next, type: 'approve', runs: [{ input: 'pricing', replies: [message.text] }] })
  await commit(db, { ...next, type: 'toggle', enabled: true })
  const [leo] = await receive(tenant_id, { ...event, eventId: 'leo-comment', contactId: 'leo' })
  const prompt = (await claimAction(db, actionKey(leo)))!
  expect(prompt.step).toEqual(question)
  await finishAction(db, prompt, { resultId: 'leo-prompt' })

  const runs = db.selectFrom('executions').selectAll().where('tenant_id', '=', tenant_id).orderBy('automation_revision')
  expect(await runs.execute()).toMatchObject([mia, { automation_revision: 2, status: 'waiting' }])
  await commit(db, { ...next, type: 'toggle', enabled: false })
  expect((await runs.execute()).map((run) => run.status)).toEqual(['cancelled', 'cancelled'])
  expect(await receive(tenant_id, message)).toEqual([])
  expect(
    await receive(tenant_id, { ...message, eventId: 'leo-dm', contactId: 'leo', text: 'leo@example.org' }),
  ).toEqual([])
})

test('active revisions remain authoritative through edits, activation and archiving', async ({ tenant }) => {
  const { tenant_id } = tenant
  const key = await enable(tenant_id, [trigger, reply])
  const draft = { ...draft_config, steps: [trigger, dm] }
  const edit = await commit(db, { ...key, type: 'automation', draft_config: draft })
  expect(edit.automations.find((a) => a.id === key.id)).toMatchObject({
    revision: 2,
    active_revision: 1,
    active_config: { steps: [trigger, reply] },
    draft_config: draft,
  })
  const [first] = await receive(tenant_id, event)
  expect(first).toMatchObject({ automation_revision: 1, steps: [trigger, reply] })
  const next = { ...key, revision: 2 }
  await commit(db, { ...next, type: 'approve', input: 'pricing' })
  await commit(db, { ...next, type: 'toggle', enabled: true })
  expect(await receive(tenant_id, { ...event, eventId: 'replacement', contactId: 'leo' })).toMatchObject([
    { automation_revision: 2, steps: draft.steps },
  ])
  expect(await claimAction(db, actionKey(first))).toMatchObject({ step: reply, accountId: `account-${tenant_id}` })
  await commit(db, { ...next, type: 'automation', draft_config })
  const archived = await commit(db, { ...key, revision: 3, type: 'archiveAutomation' })
  expect(archived.automations.find((a) => a.id === key.id)).toMatchObject({
    active_config: null,
    active_revision: null,
    enabled_at: null,
    archived_at: expect.any(String),
  })
})

test('a conflicting old account blocks the entire upgrade, then a verified mapping preserves DM history', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bloatato-accounts-'))
  const tenant_id = crypto.randomUUID(),
    id = crypto.randomUUID()
  const old = new PGlite(directory)
  await old.exec(schema)
  await old.query("insert into tenants(tenant_id,name,handle,instagram_account_id) values ($1,'Shop','shop','wrong')", [
    tenant_id,
  ])
  await old.query(
    `insert into automations (tenant_id,id,config,enabled_at,approved_at)
    values ($1,$2,$3,now(),now())`,
    [tenant_id, id, JSON.stringify({ ...draft_config, steps: [incoming, dm] })],
  )
  await old.query(
    `insert into interactions(tenant_id,account_id,event_type,event_id)
    values ($1,'shop','message.received','m')`,
    [tenant_id],
  )
  await old.query(
    `insert into executions(tenant_id,id,automation_id,account_id,sender_id,event_type,event_id,steps,cursor,status)
    values ($1,$2,$2,'shop','mia','message.received','m',$3,1,'running')`,
    [tenant_id, id, JSON.stringify([incoming, dm])],
  )
  await old.query(
    `insert into actions(tenant_id,execution_id,step_index,state,attempts,last_attempt_at,retried_at)
    values ($1,$2,1,'pending',2,$3,$3)`,
    [tenant_id, id, activation],
  )
  await old.close()
  await expect(openStudio(directory)).rejects.toThrow('conflicting Instagram account')
  const repair = new PGlite(directory)
  expect((await repair.query('select account_id from interactions')).rows).toEqual([{ account_id: 'shop' }])
  await repair.exec("update tenants set instagram_account_id='shop'")
  await repair.close()
  const disk = await openStudio(directory)
  try {
    expect(await receiveEvent(disk, message)).toEqual([])
    const run = await disk.selectFrom('executions').selectAll().executeTakeFirstOrThrow()
    expect(run).toMatchObject({ automation_revision: 1, event_type: 'dm.received', step_index: 1, contact_id: 'mia' })
    expect(await disk.selectFrom('actions').selectAll().executeTakeFirst()).toMatchObject({
      status: 'pending',
      attempted_at: null,
      retried_at: new Date(activation),
    })
    expect(await claimAction(disk, actionKey(run))).toMatchObject({
      attempts: 3,
      accountId: 'shop',
      attempted_at: null,
    })
  } finally {
    await disk.destroy()
    await rm(directory, { recursive: true, force: true })
  }
})

const stale = new Date('2026-06-01T10:00:00.000Z')
async function interrupt(run: Parameters<typeof actionKey>[0]) {
  const claim = (await claimAction(db, actionKey(run)))!
  await db
    .updateTable('actions')
    .set({ attempted_at: stale })
    .where('execution_id', '=', run.id)
    .where('step_index', '=', run.step_index)
    .execute()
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
  const waiting = await db.selectFrom('executions').selectAll().where('id', '=', run.id).executeTakeFirstOrThrow()
  expect(waiting).toMatchObject({ status: 'waiting', step_index: 3, expires_at: pending?.expires_at })
  const [resumed] = await receive(tenant_id, { ...message, replyTo: 'prompt' })
  expect(resumed).toMatchObject({ step_index: 4, id: run.id })
  expect(
    await db.selectFrom('actions').selectAll().where('execution_id', '=', run.id).orderBy('step_index').execute(),
  ).toMatchObject([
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
    return { status: 'matched' as const, resultId: lookups.length === 3 ? 'used' : 'confirmed' }
  }
  const client = { accountId, lookupDelivery }
  expect(await reconcileDeliveries(db, client)).toEqual([])
  await db
    .updateTable('actions')
    .set({ attempted_at: stale })
    .where('execution_id', '=', run.id)
    .where('step_index', '=', 2)
    .execute()
  expect(await reconcileDeliveries(db, { accountId: 'unlinked', lookupDelivery })).toEqual([])
  for (const status of ['unavailable', 'not_found', 'ambiguous', 'matched']) {
    expect(await reconcileDeliveries(db, client)).toMatchObject([{ status }])
    expect(await reconcileDeliveries(db, client)).toEqual([])
    expect(await claimAction(db, claim)).toBeUndefined()
    await db
      .updateTable('actions')
      .set({ history_checked_at: sql`statement_timestamp()-interval '6 minutes'` })
      .where('execution_id', '=', run.id)
      .where('step_index', '=', 2)
      .execute()
  }
  expect(lookups).toHaveLength(4)
  expect(lookups[0]).toEqual({ type: 'dm.send', contactId: message.contactId, text: dm.text, attemptedAt: stale })
  expect(await db.selectFrom('executions').select('status').where('id', '=', run.id).executeTakeFirst()).toEqual({
    status: 'completed',
  })
})

test('history results cannot advance cancelled work, race a receipt or advance twice', async ({ tenant }) => {
  const { tenant_id } = tenant
  const accountId = `account-${tenant_id}`
  const key = await enable(tenant_id, [trigger, reply, dm])
  for (const race of ['workers', 'receipt', 'disable']) {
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
    const results =
      race === 'workers'
        ? (await Promise.all([reconcileDeliveries(db, client), reconcileDeliveries(db, client)])).flat()
        : await reconcileDeliveries(db, client)
    expect(results).toHaveLength(race === 'workers' ? 1 : 0)
    const records = await db
      .selectFrom('actions')
      .selectAll()
      .where('execution_id', '=', run.id)
      .orderBy('step_index')
      .execute()
    expect(records).toHaveLength(race === 'disable' ? 1 : 2)
    expect(records[0].result_id).toBe(race === 'disable' ? null : race === 'receipt' ? 'direct' : race)
  }
})
