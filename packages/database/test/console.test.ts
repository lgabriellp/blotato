import { InputError, type Step } from '@bloatato/contracts'
import {
  defineSteps,
  dm,
  emailRequest,
  incoming,
  legacy,
  link,
  pricingEvents,
  reply,
  trigger,
  wait,
} from '@bloatato/testing/pricing'
import { random } from '@bloatato/testing/random'
import { describe, expect, test } from 'vitest'
import { activation, draft_config, TestEnv } from './console.test-env.ts'

const pricingFlow = defineSteps({
  receiveComment: trigger,
  publicReply: reply,
  askForEmailDm: dm,
  waitForEmailDm: wait,
  sendLinkDm: link,
})
const publicFlow = defineSteps({ receiveComment: trigger, publicReply: reply })
const directFlow = defineSteps({ receiveDm: incoming, answerDm: dm })
const variants: [string, Step[]][] = [
  ['public reply', [trigger, reply]],
  ['private reply', [trigger, dm]],
  ['private then public reply', [trigger, dm, reply]],
  ['incoming DM', [incoming, dm, link]],
]

test.concurrent('preserves automation state and comment and DM deduplication across the event_id upgrade', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const events = pricingEvents()
  const { event, message } = events
  await env.upgradeEventIds(events)

  expect(env.getEnabledAt()).toEqual(expect.any(String))
  expect(env.getUpgradedAutomations()).toMatchObject([
    { tenant_id: env.getTenantId(), enabled_at: env.getEnabledAt(), draft_config },
  ])
  expect(env.getUpgradedInteractions()).toEqual([
    { event_type: event.type, event_id: event.eventId },
    { event_type: message.type, event_id: event.eventId },
  ])
  expect(env.getDuplicateComment()).toEqual([])
  expect(env.getRecipient()).toEqual({ comment_id: event.eventId })
  expect(env.getResumedStep()).toEqual(dm)
  expect(env.getDuplicateMessage()).toEqual([])
  expect(env.getReply()).toMatchObject([
    { id: env.getRun().id, event_id: event.eventId, step_index: pricingFlow.stepNames.sendLinkDm },
  ])
})

test.concurrent('prevents profile deletion from removing automations', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const profile = env.getProfile()
  const other = await env.createProfile()
  for (const { tenant_id } of [profile, other]) {
    await env.applyChange({ change: { type: 'automation', tenant_id, draft_config } })
  }
  const name = random.text()
  await env.applyChange({ change: { ...profile, type: 'tenant', name } })
  expect(await env.getStoredProfile({ tenantId: profile.tenant_id })).toMatchObject({ name })
  await env.tryChange({ change: { type: 'removeTenant' } })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('cannot be deleted') })
  expect(await env.getStoredProfile({ tenantId: profile.tenant_id })).toBeDefined()
  for (const { tenant_id } of [profile, other]) {
    expect(await env.getProfileAutomations({ tenantId: tenant_id })).toHaveLength(1)
  }
})

test.concurrent('requires a completed simulation and approval before enabling each revision', async () => {
  const env = new TestEnv()
  await env.setupTenant()
  const id = (await env.applyChange({ change: { type: 'automation', draft_config } })).automationId!
  const { revision } = env.getAutomation({ id })
  expect(env.getAutomation({ id })).toMatchObject({ archived_at: null, enabled_at: null, approved_at: null })
  const enable = { type: 'toggle', id, revision, enabled: true }
  const approve = { type: 'approve', id, revision, input: 'Pricing', emails: [random.email()] }
  const other = await env.createProfile()
  await env.tryChange({ change: { ...enable, tenant_id: other.tenant_id } })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('Automation no longer exists') })
  await env.tryChange({ change: enable })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('Approve') })
  for (const invalid of [
    { input: random.text() },
    { emails: [random.invalidEmail()] },
    { emails: [random.email(), random.email()] },
  ]) {
    await env.tryChange({ change: { ...approve, ...invalid } })
    expect(env.getError()).toMatchObject({ message: expect.stringContaining('test conversation') })
  }
  await env.tryChange({ change: { ...approve, runs: [approve, approve] } })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('one test conversation') })
  await env.applyChange({ change: approve })
  expect(env.getAutomation({ id })).toMatchObject({ approved_at: expect.any(String), enabled_at: null })
  await env.applyChange({ change: enable })
  expect(env.getAutomation({ id }).enabled_at).toEqual(expect.any(String))
  await env.setEnabledAt({ id, at: activation })
  await env.applyChange({ change: enable })
  expect(env.getAutomation({ id }).enabled_at).toBe(activation)
  const keyword = random.keyword()
  const steps = [{ ...trigger, keyword }, dm]
  await env.applyChange({ change: { type: 'automation', id, revision, draft_config: { ...draft_config, steps } } })
  expect(await env.getStoredAutomation({ id })).toMatchObject({
    enabled_at: activation,
    active_config: draft_config,
    revision: 2,
    approved_at: null,
    draft_config: { steps },
  })
  await env.tryChange({ change: approve })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('changed') })
  const replace = { ...enable, revision: 2 }
  await env.tryChange({ change: replace })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('Approve') })
  await env.applyChange({ change: { ...approve, revision: 2, input: keyword, emails: undefined } })
  expect(env.getAutomation({ id }).enabled_at).toBe(activation)
  await env.applyChange({ change: replace })
  const replacement = env.getAutomation({ id })
  expect(env.getAutomation({ id })).toMatchObject({
    active_config: replacement.draft_config,
    active_revision: 2,
    approved_at: expect.any(String),
    enabled_at: expect.any(String),
  })
  expect(env.getAutomation({ id }).enabled_at).not.toBe(activation)
  await env.applyChange({ change: { ...replace, enabled: false } })
  expect(env.getAutomation({ id })).toMatchObject({ enabled_at: null, last_enabled_at: replacement.enabled_at })
  await env.tryChange({ change: { type: 'removeAutomation', id, revision: 2 } })
  expect(env.getError()).toBeInstanceOf(InputError)
  const archive = { type: 'archiveAutomation', id, revision: 2 }
  await env.tryChange({ change: { ...archive, revision: 1 } })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('changed') })
  await env.tryChange({ change: { ...archive, tenant_id: other.tenant_id } })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('no longer exists') })
  await env.applyChange({ change: archive })
  expect(env.getAutomation({ id })).toMatchObject({ archived_at: expect.any(String), enabled_at: null })
  await env.tryChange({ change: replace })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('read-only') })
})

test.concurrent('warns about overlapping triggers and actual test matches within a tenant', async () => {
  const env = new TestEnv()
  await env.setupTenant()
  const steps = pricingFlow.steps
  const current = env.createDraft({ tenantId: env.getProfile().tenant_id, steps })
  const other = env.createDraft({ tenantId: (await env.createProfile()).tenant_id, steps })
  for (const [keyword, count, input] of [
    ['PRICING', 1],
    ['pric', 1],
    ['Pricing guide', 1],
    ['guide', 0],
    ['guide', 1, 'Pricing guide'],
  ] as const) {
    env.checkConflicts({ items: [current, other], rule: { ...trigger, keyword }, input })
    expect(env.getMatches()).toHaveLength(count)
  }
  env.checkConflicts({ items: [current], rule: trigger, exclude: current.id })
  expect(env.getMatches()).toHaveLength(0)
  env.checkConflicts({ items: [current], rule: incoming })
  expect(env.getMatches()).toHaveLength(0)
})

test.concurrent('competing edits preserve the enabled sequence and reject the stale writer', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const { id } = await env.setupAutomation({
    steps: pricingFlow.steps,
    approval: { input: legacy.keyword, replies: [random.email()] },
  })
  const edit = (revision: number) => ({
    id,
    revision,
    type: 'automation',
    draft_config: {
      ...draft_config,
      steps: [{ ...trigger, keyword: random.keyword() }, ...pricingFlow.steps.slice(1)],
    },
  })
  await env.applyConcurrently({ changes: [edit(1), edit(1)] })
  expect(env.getAcceptedEdits()).toHaveLength(1)
  expect(env.getStaleWriter()).toBeInstanceOf(InputError)
  await env.applyChange({ change: edit(2) })
  expect(env.getAutomation({ id })).toMatchObject({
    active_config: draft_config,
    enabled_at: expect.any(String),
    approved_at: null,
    revision: 3,
  })
  env.checkConflicts({ items: [env.getAutomation({ id })], rule: trigger })
  expect(env.getMatches()).toEqual([{ name: draft_config.name, keyword: trigger.keyword, enabled: true }])
})

test.concurrent('rejects duplicate handles and unsafe links', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const handle = `@${env.getProfile().handle.toUpperCase()}`
  await env.tryPayload({ payload: { type: 'tenant', name: 'Other', handle } })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('already has a profile') })
  env.tryReadConfig({ config: { ...legacy, link: 'javascript:alert(1)' } })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('link') })
})

test.concurrent('simulation ignores a missed keyword, waits on an invalid email and returns the link for a valid email', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const { steps, stepNames } = pricingFlow
  const input = 'PRICING please'
  env.simulate({ steps, input: random.text() })

  expect(env.getSimulation()).toEqual({ stage: 'unmatched' })
  env.simulate({ steps, input, replies: [random.invalidEmail()] })
  expect(env.getSimulation()).toEqual({
    stage: 'waiting',
    actions: [reply, dm],
    stepIndex: stepNames.waitForEmailDm,
    replyIndex: 0,
  })
  env.simulate({ steps, input, replies: [random.email()] })
  expect(env.getSimulation()).toMatchObject({
    stage: 'complete',
    actions: [reply, dm, link],
  })
})

test.concurrent('saving typed steps for a legacy automation keeps its active version and clears approval', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const id = random.id()
  await env.setupStoredAutomation({ id, revision: 1, draft: legacy, active: legacy, approvedAt: activation })
  const saved = await env.getStoredAutomation({ id })
  expect(await env.getStoredAutomation({ id })).toMatchObject({ enabled_at: activation })
  expect(await env.getStoredAutomation({ id }).then((row) => row.draft_config)).toEqual(draft_config)
  await env.applyChange({ change: { type: 'automation', id, revision: 1, draft_config: saved.draft_config } })
  expect(await env.getStoredRow({ id })).toMatchObject({
    tenant_id: env.getProfile().tenant_id,
    id,
    enabled_at: new Date(activation),
    draft_config,
    active_config: legacy,
    approved_at: null,
  })
})
for (const [name, steps] of variants) {
  test.concurrent(`runs ${name} without requiring an email`, async () => {
    const env = new TestEnv()
    await env.setupTenant()

    const id = (await env.applyChange({ change: { type: 'automation', draft_config: { ...draft_config, steps } } }))
      .automationId!
    env.simulate({ steps: env.getAutomation({ id }).draft_config.steps, input: 'PRICING' })

    expect(env.getAutomation({ id }).draft_config.steps).toEqual(steps)
    expect(env.getSimulation()).toEqual({
      stage: 'complete',
      actions: steps.slice(1),
    })
  })
}

test.concurrent('DM rules filter simulation inputs and require matching follow-up replies for approval', async () => {
  const env = new TestEnv()
  await env.setupTenant()
  for (const input of [
    'No address',
    'a..b@example.com',
    'a@-example.org',
    'a@ex_ample.org',
    'a@example.org@email.com',
  ]) {
    env.simulate({ steps: [wait, dm], input })
    expect(env.getSimulation()).toEqual({ stage: 'unmatched' })
  }
  const message = `My email is ${random.email().replace('@', '+test@')}, thanks!`
  env.simulate({ steps: [wait, dm], input: message })
  expect(env.getSimulation()).toMatchObject({ stage: 'complete' })
  const keyword = random.keyword()
  const { steps, stepNames } = defineSteps({
    receiveComment: trigger,
    askForEmailDm: dm,
    waitForEmailDm: { ...wait, keyword },
    sendLinkDm: link,
    waitForFollowUpDm: incoming,
    replyDm: dm,
  })
  const saved = await env.applyChange({ change: { type: 'automation', draft_config: { ...draft_config, steps } } })
  env.checkConflicts({ items: saved.automations, rule: incoming })
  expect(env.getMatches()).toEqual([])
  const input = legacy.keyword
  env.simulate({ steps, input, replies: [message, random.text()] })
  expect(env.getSimulation()).toEqual({
    stage: 'waiting',
    stepIndex: stepNames.waitForEmailDm,
    actions: [dm],
    replyIndex: 0,
  })
  const replies = [`${keyword} ${message}`]
  env.simulate({ steps, input, replies })
  expect(env.getSimulation()).toEqual({
    stage: 'waiting',
    stepIndex: stepNames.waitForFollowUpDm,
    actions: [dm, link],
    replyIndex: 1,
  })
  const id = saved.automationId!
  const approve = { type: 'approve', id, revision: 1 }
  await env.tryChange({ change: { ...approve, runs: [{ input, replies }] } })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('test conversation') })
  replies.push(random.text())
  env.simulate({ steps, input, replies })
  expect(env.getSimulation()).toEqual({ stage: 'complete', actions: [dm, link, dm] })
  await env.applyChange({ change: { ...approve, runs: [{ input, replies }] } })
  expect(env.getAutomation({ id }).approved_at).toEqual(expect.any(String))
})

test.concurrent('converts legacy linear graphs, including their active versions, to flat typed steps', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const oldTrigger = { event: 'comment.received' as const, keyword: legacy.keyword }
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

  const id = random.id()
  await env.setupStoredAutomation({ id, revision: 2, draft: graph, active: fixed, approvedAt: null })
  const converted = {
    name: legacy.name,
    cover: 1,
    maxConversationsPerPerson: null,
    replyDays: 7,
    steps: pricingFlow.steps,
  }
  expect(await env.getStoredAutomation({ id }).then((row) => row.draft_config)).toEqual(converted)
  expect(await env.getStoredAutomation({ id }).then((row) => row.active_config)).toEqual(converted)
  const saved = await env.applyChange({ change: { type: 'automation', draft_config: graph } })
  expect(env.getAutomation({ id: saved.automationId! }).draft_config).toEqual(converted)
})

test.concurrent('preserves older branches for repair and blocks implicit approval or activation', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const start = { event: 'comment.received' as const, keyword: legacy.keyword }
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

    await env.tryChange({ change: { type: 'automation', draft_config: old } })
    expect(env.getError()).toBeInstanceOf(InputError)
    const key = { id: random.id(), revision: 1 }
    await env.setupStoredAutomation({ ...key, draft: old, active: old, approvedAt: activation })
    await env.applyChange({ change: { ...key, type: 'toggle', enabled: false } })
    expect(env.getAutomation(key).draft_config.repair).toEqual([
      [trigger, reply],
      [trigger, dm],
    ])
    const steps = env.getAutomation(key).draft_config.repair![1]
    await env.tryChange({ change: { ...key, type: 'approve', input: legacy.keyword } })
    expect(env.getError()).toBeInstanceOf(InputError)
    await env.tryChange({ change: { ...key, type: 'toggle', enabled: true } })
    expect(env.getError()).toBeInstanceOf(InputError)
    await env.applyChange({ change: { ...key, type: 'automation', draft_config: { ...draft_config, steps } } })
    expect(env.getAutomation(key)).toMatchObject({
      revision: 2,
      approved_at: null,
      draft_config: { steps: [trigger, dm] },
    })
  }
})

test.concurrent('rejects invalid ordering, mixed step shapes, incompatible tasks and legacy connections', async () => {
  const env = new TestEnv()
  await env.setupTenant()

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
    await env.tryChange({ change: { type: 'automation', draft_config: { ...draft_config, steps } } })
    expect(env.getError(), JSON.stringify(steps)).toBeInstanceOf(InputError)
  }
  const action = { type: 'send_dm', id: 'a', after: 'trigger', text: 'Hi' }
  for (const actions of [[action, action], [{ ...action, after: 'a' }], [{ ...action, after: 'missing' }]]) {
    const nodes = { trigger: { event: 'message.received' }, actions }

    await env.tryChange({ change: { type: 'automation', draft_config: { name: 'Old', cover: 1, nodes } } })
    expect(env.getError(), JSON.stringify(nodes)).toBeInstanceOf(InputError)
  }
})

test.concurrent('rejects malformed API payloads without changing a saved workflow', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const saved = await env.applyChange({ change: { type: 'automation', draft_config } })
  const key = { tenant_id: env.getProfile().tenant_id, id: saved.automationId!, revision: 1 }
  for (const payload of [
    null,
    {},
    { ...key, type: 'toggle', enabled: 'false' },
    { ...key, type: 'removeAutomation', revision: undefined },
    { ...key, type: 'approve', runs: [{ input: legacy.keyword, replies: random.email() }] },
    { ...key, type: 'automation', draft_config: { ...draft_config, steps: [trigger, null] } },
    {
      ...key,
      type: 'automation',
      draft_config: { ...draft_config, steps: [trigger, { ...reply, text: 'x'.repeat(501) }] },
    },
  ]) {
    await env.tryPayload({ payload })
    expect(env.getError(), JSON.stringify(payload)).toBeInstanceOf(InputError)
  }
  expect(await env.getStoredAutomation({ id: key.id })).toMatchObject({ ...key, draft_config, approved_at: null })
})

test.concurrent('requires actions on the entry trigger and every DM reply before saving, approving or enabling', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const saved = await env.applyChange({ change: { type: 'automation', draft_config } })
  const key = { id: saved.automationId!, revision: 1 }
  const error = { message: expect.stringContaining('at least one action') }
  for (const steps of [[trigger], [trigger, reply, dm, wait]]) {
    const draft = { ...draft_config, steps }
    const create = { type: 'automation', draft_config: draft }
    await env.tryChange({ change: create })
    expect(env.getError()).toMatchObject(error)
    await env.tryChange({ change: { ...create, ...key } })
    expect(env.getError()).toMatchObject(error)
    const stored = { id: random.id(), revision: 1 }
    await env.setupStoredAutomation({ ...stored, draft, active: null, approvedAt: activation })
    await env.tryChange({ change: { ...stored, type: 'approve', input: legacy.keyword } })
    expect(env.getError()).toMatchObject(error)
    await env.tryChange({ change: { ...stored, type: 'toggle', enabled: true } })
    expect(env.getError()).toMatchObject(error)
  }
  expect(await env.getStoredAutomation({ id: key.id })).toMatchObject({
    ...key,
    tenant_id: env.getProfile().tenant_id,
    draft_config,
  })
})

test.concurrent('rejects invalid profile fields, automation fields and missing records', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const profile = { ...env.getProfile(), type: 'tenant' }
  for (const handle of ['.', 'a..b', '.abc', 'name.', 'a b', 'a'.repeat(31)]) {
    await env.tryChange({ change: { ...profile, handle } })
    expect(env.getError(), handle).toMatchObject({ message: expect.stringContaining('handle') })
  }
  await env.tryChange({ change: { ...profile, name: '  ' } })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('Profile name') })
  const create = { type: 'automation', draft_config }
  for (const fields of [
    { name: ' ' },
    { name: 'a'.repeat(81) },
    { name: 'foo\0bar' },
    { cover: -1 },
    { replyDays: 0 },
    { replyDays: 366 },
    { replyDays: 1.5 },
    { maxConversationsPerPerson: 0 },
    { maxConversationsPerPerson: -1 },
    { maxConversationsPerPerson: 1.5 },
    { maxConversationsPerPerson: '1' },
    { steps: [{ ...trigger, keyword: ' ' }, reply] },
  ]) {
    await env.tryChange({ change: { ...create, draft_config: { ...draft_config, ...fields } } })
    expect(env.getError(), JSON.stringify(fields)).toBeInstanceOf(InputError)
  }
  await env.tryChange({ change: { ...create, revision: 1 } })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('Missing automation ID') })
  const remove = { type: 'removeTenant' }
  await env.applyChange({ change: remove })
  for (const change of [remove, profile, create]) {
    await env.tryChange({ change })
    expect(env.getError()).toMatchObject({ message: expect.stringContaining('Profile no longer exists') })
  }
})

test.concurrent('unmatched events do not prevent removal of a profile without automations', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.receiveComment({ comment: pricingEvents().event })
  expect(env.getReceived()).toEqual([])
  await env.applyChange({ change: { type: 'removeTenant' } })
  expect(await env.getInteractions()).toEqual([])
})

test.concurrent('TRG-14 a public reply can wait for a DM, then a second comment owns both of its responses', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const keyword = random.keyword()
  const { steps, stepNames } = defineSteps({
    receiveComment: trigger,
    publicReply: { ...reply, text: 'DM your email' },
    waitForEmailDm: wait,
    askForCommentDm: { ...dm, text: `Comment ${keyword} for your link` },
    waitForComment: { ...trigger, keyword },
    replyAgain: reply,
    sendLinkDm: link,
  })
  const { event, message } = pricingEvents()
  const approval = { input: event.text, replies: [message.text, keyword] }
  env.simulate({ steps, input: event.text, replies: [message.text, random.text()] })
  expect(env.getSimulation()).toMatchObject({ stage: 'waiting', stepIndex: stepNames.waitForComment })
  env.simulate({ steps, ...approval })
  expect(env.getSimulation()).toMatchObject({ stage: 'complete' })
  await env.setupAutomation({ steps, approval })

  const run = await env.receiveComment({ comment: event })
  const { id } = run
  expect(await env.getStepIndex({ id })).toBe(stepNames.publicReply)
  const first = await env.claimDelivery({ run })
  expect(env.getClaim()?.recipient).toEqual({ comment_id: event.eventId })
  await env.finishDelivery({ claim: first, result: { resultId: random.id() } })
  expect(await env.getStepIndex({ id })).toBe(stepNames.waitForEmailDm)

  const resumed = await env.receiveDm({ dm: message })
  expect(await env.getStepIndex({ id })).toBe(stepNames.askForCommentDm)
  const second = await env.claimDelivery({ run: resumed })
  expect(env.getClaim()?.recipient).toEqual({ id: message.contactId })
  await env.finishDelivery({ claim: second, result: { resultId: random.id() } })
  expect(await env.getStepIndex({ id })).toBe(stepNames.waitForComment)

  const followUp = { ...event, eventId: random.eventId(), text: `${keyword} please`, occurredAt: Date.now() }
  const wrongId = random.eventId()
  const staleId = random.eventId()
  await env.receiveComment({ comment: { ...followUp, eventId: wrongId, text: random.text() } })
  expect(env.getReceived()).toEqual([])
  expect(await env.getStepIndex({ id })).toBe(stepNames.waitForComment)
  await env.receiveComment({ comment: { ...followUp, eventId: staleId, occurredAt: event.occurredAt } })
  expect(env.getReceived()).toEqual([])
  expect(await env.getStepIndex({ id })).toBe(stepNames.waitForComment)

  const continued = await env.receiveComment({ comment: followUp })
  expect(env.getReceived()).toMatchObject([
    { id, event_id: event.eventId, last_comment_id: followUp.eventId, step_index: stepNames.replyAgain },
  ])
  await env.receiveComment({ comment: followUp })
  expect(env.getReceived()).toEqual([])
  expect(await env.getStepIndex({ id })).toBe(stepNames.replyAgain)
  expect(await env.getTimeline()).toHaveLength(5)
  expect(await env.getTimeline()).toEqual(
    expect.arrayContaining([
      { event_id: event.eventId, conversation_id: id, step_index: stepNames.receiveComment, outcome: 'matched' },
      {
        event_id: message.eventId,
        conversation_id: id,
        step_index: stepNames.waitForEmailDm,
        outcome: 'matched',
      },
      {
        event_id: followUp.eventId,
        conversation_id: id,
        step_index: stepNames.waitForComment,
        outcome: 'matched',
      },
      { event_id: staleId, conversation_id: null, step_index: null, outcome: 'ignored' },
      { event_id: wrongId, conversation_id: id, step_index: stepNames.waitForComment, outcome: 'unmatched' },
    ]),
  )

  const third = await env.claimDelivery({ run: continued })
  expect(env.getClaim()?.recipient).toEqual({ comment_id: followUp.eventId })
  const sent = await env.finishDelivery({ claim: third, result: { resultId: random.id() } })
  expect(await env.getStepIndex({ id })).toBe(stepNames.sendLinkDm)
  const final = await env.claimDelivery({ run: sent })
  expect(env.getClaim()?.recipient).toEqual({ comment_id: followUp.eventId })
  await env.finishDelivery({ claim: final, result: { resultId: random.id() } })
  expect(env.getResult()).toMatchObject({ status: 'completed', step_index: stepNames.completed })
})

test.concurrent('a person can start another conversation when the per-person limit is omitted', async () => {
  const env = new TestEnv()
  await env.setupTenant()
  const { steps, stepNames } = publicFlow
  const { event } = pricingEvents()
  const approval = { input: event.text, replies: [] }
  const { id } = await env.setupAutomation({ steps, approval })
  expect(await env.getStoredAutomation({ id })).toMatchObject({ draft_config: { maxConversationsPerPerson: null } })
  const contactId = random.contactId()
  for (let i = 0; i < 3; i++) {
    const run = await env.receiveComment({ comment: { ...event, contactId, eventId: random.eventId() } })
    expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.publicReply)
    const claim = await env.claimDelivery({ run })
    await env.finishDelivery({ claim, result: { resultId: random.id() } })
    expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.completed)
  }
  expect(await env.getCompletedConversations({ contactId })).toHaveLength(3)
})

test.concurrent('conversations are sequential and a denied interaction stays consumed', async () => {
  const env = new TestEnv()
  await env.setupTenant()
  const { steps, stepNames } = publicFlow
  const { event } = pricingEvents()
  const approval = { input: event.text, replies: [] }
  await env.setupAutomation({ steps, approval })
  const comments = [event, { ...event, eventId: random.eventId() }]
  await env.receiveComments({ comments })
  expect(env.getReceived()).toHaveLength(1)
  const [run] = env.getReceived()
  const denied = comments.find((c) => c.eventId !== run.event_id)!
  expect(await env.getInteractions()).toHaveLength(2)
  expect(await env.getInteraction({ eventId: denied.eventId })).toMatchObject({
    contact_id: event.contactId,
    conversation_id: run.id,
    outcome: 'denied',
    denied_reason: 'conversation_active',
  })
  await env.tryInsertConversation({ run, eventId: denied.eventId })
  expect(env.getError()).toMatchObject({ constraint: 'one_active_conversation' })
  const claim = await env.claimDelivery({ run })
  await env.finishDelivery({ claim, result: { resultId: random.id() } })
  expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.completed)
  await env.receiveComment({ comment: denied })
  expect(env.getReceived()).toEqual([])
  await env.receiveComment({ comment: { ...event, eventId: random.eventId() } })
  expect(env.getReceived()).toHaveLength(1)
})

test.concurrent('only the earliest enabled match can start, even if its limit is exhausted', async () => {
  const env = new TestEnv()
  await env.setupTenant()
  const { steps, stepNames } = publicFlow
  const { event } = pricingEvents()
  const approval = { input: event.text, replies: [] }
  const later = await env.setupAutomation({ steps: [trigger, dm], approval })
  const first = await env.setupAutomation({ steps, approval, maxConversationsPerPerson: 1 })
  await env.setEnabledAt({ id: first.id, at: activation })
  const run = await env.receiveComment({ comment: event })
  expect(env.getReceived()).toMatchObject([{ automation_id: first.id, step_index: stepNames.publicReply }])
  const claim = await env.claimDelivery({ run })
  await env.finishDelivery({ claim, result: { resultId: random.id() } })
  expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.completed)
  const eventId = random.eventId()
  await env.receiveComment({ comment: { ...event, eventId } })
  expect(env.getReceived()).toEqual([])
  expect(await env.getInteraction({ eventId })).toMatchObject({
    denied_reason: 'conversation_limit',
    conversation_id: null,
    outcome: 'denied',
  })
  await env.receiveComment({ comment: { ...event, eventId: random.eventId(), contactId: random.contactId() } })
  expect(env.getReceived()).toMatchObject([{ automation_id: first.id }])
  await env.applyChange({ change: { ...first, type: 'toggle', enabled: false } })
  await env.receiveComment({ comment: { ...event, eventId: random.eventId() } })
  expect(env.getReceived()).toMatchObject([{ automation_id: later.id }])
})

test.concurrent('a conversation counts once across retries, cancellations and revisions until the limit is cleared', async () => {
  const env = new TestEnv()
  await env.setupTenant()
  const { steps, stepNames } = publicFlow
  const { event } = pricingEvents()
  const approval = { input: event.text, replies: [] }
  const key = await env.setupAutomation({ steps, approval, maxConversationsPerPerson: 2 })
  const run = await env.receiveComment({ comment: event })
  expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.publicReply)
  await env.receiveComment({ comment: { ...event, eventId: random.eventId() } })
  expect(env.getReceived()).toEqual([])
  for (const error of ['transient', 'permanent'] as const) {
    const claim = await env.claimDelivery({ run })
    await env.finishDelivery({ claim, result: { error } })
  }
  await env.receiveComment({ comment: { ...event, eventId: random.eventId() } })
  expect(env.getReceived()).toHaveLength(1)
  await env.applyChange({ change: { ...key, type: 'toggle', enabled: false } })
  for (const [revision, maxConversationsPerPerson, count] of [
    [2, 2, 0],
    [3, null, 1],
  ] as const) {
    await env.applyChange({
      change: {
        ...key,
        revision: revision - 1,
        type: 'automation',
        draft_config: { ...draft_config, steps, maxConversationsPerPerson },
      },
    })
    await env.applyChange({ change: { ...key, revision, type: 'approve', input: event.text } })
    await env.applyChange({ change: { ...key, revision, type: 'toggle', enabled: true } })
    await env.receiveComment({ comment: { ...event, eventId: random.eventId() } })
    expect(env.getReceived()).toHaveLength(count)
  }
})

test.concurrent('one immutable action per pending step, with no duplicate claims, completions or conversation replay', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const { event, message } = pricingEvents()
  const { steps, stepNames } = pricingFlow
  const key = await env.setupAutomation({ steps, approval: { input: event.text, replies: [random.email()] } })
  const run = await env.receiveComment({ comment: event })
  const { id } = run
  expect(await env.getStepIndex({ id })).toBe(stepNames.publicReply)
  const edit = { steps: [trigger, link] }
  await env.tryUpdateConversation({ id, change: edit })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('rewrite') })
  await env.claimDelivery({ run: { ...run, step_index: stepNames.askForEmailDm } })
  expect(env.getClaim()).toBeUndefined()
  await env.claimDelivery({ run: { ...run, tenant_id: random.id() } })
  expect(env.getClaim()).toBeUndefined()

  const claim = await env.claimDelivery({ run, copies: 2 })
  expect(env.getClaims()).toHaveLength(1)
  const next = await env.finishDelivery({ claim, result: { resultId: random.id() }, copies: 2 })
  expect(env.getResults()).toHaveLength(1)
  expect(await env.getStepIndex({ id })).toBe(stepNames.askForEmailDm)

  await env.applyChange({ change: { ...key, type: 'automation', draft_config: { ...draft_config, ...edit } } })
  const prompt = await env.claimDelivery({ run: next })
  expect(env.getClaim()).toMatchObject({ step: dm, recipient: { comment_id: event.eventId }, attempts: 1 })
  await env.finishDelivery({ claim: prompt, result: { error: 'transient' } })
  const retry = await env.claimDelivery({ run: next })
  expect(env.getClaim()).toMatchObject({ step: dm, recipient: { comment_id: event.eventId }, attempts: 2 })
  await env.tryDm({ dm: message })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('Defer') })
  await env.finishDelivery({ claim: prompt, result: { resultId: random.id() } })
  expect(env.getResult()).toBeUndefined()
  expect(await env.getStepIndex({ id })).toBe(stepNames.askForEmailDm)
  const resultId = random.id()
  await env.finishDelivery({ claim: retry, result: { resultId } })
  expect(env.getResult()).toMatchObject({ status: 'waiting', step_index: stepNames.waitForEmailDm })
  const resumed = await env.receiveDm({ dm: { ...message, replyTo: resultId } })
  expect(env.getReceived()).toMatchObject([{ id, step_index: stepNames.sendLinkDm }])
  const last = await env.claimDelivery({ run: resumed })
  expect(env.getClaim()).toMatchObject({ step: link, recipient: { id: event.contactId } })
  await env.finishDelivery({ claim: last, result: { resultId: random.id() } })
  expect(env.getResult()).toMatchObject({ status: 'completed', step_index: stepNames.completed })

  await env.tryUpdateConversation({ id, change: { status: 'running', step_index: stepNames.publicReply } })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('replay') })
  await env.receiveComment({ comment: event })
  expect(env.getReceived()).toEqual([])
  await env.receiveDm({ dm: message })
  expect(env.getReceived()).toEqual([])
  await env.claimDelivery({ run })
  expect(env.getClaim()).toBeUndefined()
  expect(await env.getDeliveries({ id })).toHaveLength(3)
})

describe('comment → request email → send link', () => {
  test.concurrent('a pending reply owns the DM, even when invalid, duplicated or also matching an entry trigger', async () => {
    const env = new TestEnv()
    await env.setupTenant()
    const { steps, stepNames } = emailRequest
    const { event, message } = pricingEvents()
    await env.setupAutomation({ steps, approval: { input: event.text, replies: [random.email()] } })
    const direct = await env.setupAutomation({
      steps: directFlow.steps,
      approval: { input: random.text(), replies: [] },
    })
    const run = await env.receiveComment({ comment: event })
    expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.askForEmailDm)
    const claim = await env.claimDelivery({ run })
    const resultId = random.id()
    const waiting = await env.finishDelivery({ claim, result: { resultId } })
    expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.waitForEmailDm)
    const other = { ...event, eventId: random.eventId() }
    await env.receiveComment({ comment: other })
    expect(env.getReceived()).toEqual([])
    await env.receiveDm({ dm: { ...message, eventId: random.eventId(), text: random.invalidEmail() } })
    expect(env.getReceived()).toEqual([])
    await env.receiveDm({ dm: { ...message, eventId: random.eventId(), replyTo: random.id() } })
    expect(env.getReceived()).toEqual([])
    expect(await env.getConversation({ id: run.id })).toEqual(waiting)
    const accepted = await env.receiveDm({ dm: message, copies: 2 })
    expect(env.getReceived()).toMatchObject([{ id: run.id, step_index: stepNames.sendLinkDm }])
    await env.receiveDm({ dm: message })
    expect(env.getReceived()).toEqual([])
    await env.receiveDm({ dm: { ...message, eventId: random.eventId() } })
    expect(env.getReceived()).toEqual([])
    const last = await env.claimDelivery({ run: accepted })
    await env.finishDelivery({ claim: last, result: { resultId: random.id() } })
    expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.completed)
    await env.receiveComment({ comment: other })
    expect(env.getReceived()).toEqual([])
    expect(await env.getInteractions()).toHaveLength(6)
    expect(await env.getSerializedHistory()).not.toContain(message.text)
    await env.receiveDm({ dm: { ...message, eventId: random.eventId() } })
    expect(env.getReceived()).toMatchObject([{ automation_id: direct.id }])
  })

  test.concurrent('waits expire permanently and a later input cannot restart the conversation', async () => {
    const env = new TestEnv()
    await env.setupTenant()
    const { steps, stepNames } = emailRequest
    const { event, message } = pricingEvents()
    await env.setupAutomation({ steps, approval: { input: event.text, replies: [random.email()] } })
    const run = await env.receiveComment({ comment: event })
    expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.askForEmailDm)
    const claim = await env.claimDelivery({ run })
    const resultId = random.id()
    await env.finishDelivery({ claim, result: { resultId } })
    expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.waitForEmailDm)
    expect(await env.getRemainingTime({ id: run.id })).toBeCloseTo(7 * 86400000, -4)
    await env.expireConversation({ id: run.id })
    await env.receiveDm({ dm: message })
    expect(env.getReceived()).toEqual([])
    await env.receiveComment({ comment: event })
    expect(env.getReceived()).toEqual([])
    expect(await env.getConversation({ id: run.id })).toMatchObject({
      status: 'expired',
      step_index: stepNames.waitForEmailDm,
    })
  })
})
test.concurrent('only confirmed transient failures retry, at most three times on the same action', async () => {
  const env = new TestEnv()
  await env.setupTenant()
  const { steps, stepNames } = publicFlow
  await env.setupAutomation({ steps, approval: { input: legacy.keyword, replies: [] } })
  for (const [error, attempts, status] of [
    ['transient', 4, 'failed'],
    ['permanent', 1, 'failed'],
    ['unknown', 1, 'unknown'],
  ] as const) {
    const { event } = pricingEvents()
    const run = await env.receiveComment({ comment: event })
    expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.publicReply)
    let firstAttempt: Date | null = null
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const claim = await env.claimDelivery({ run })
      firstAttempt ??= claim.attempted_at
      expect(env.getClaim()).toMatchObject({ attempts: attempt, attempted_at: expect.any(Date) })
      expect(env.getClaim()?.attempted_at).toEqual(firstAttempt)
      if (attempt === 1) expect(env.getClaim()?.retried_at).toBeNull()
      if (attempt > 1) expect(env.getClaim()?.retried_at).toBeInstanceOf(Date)
      await env.finishDelivery({ claim, result: { error } })
      if (attempt === attempts && status === 'failed') expect(env.getResult()?.status).toBe('failed')
      if (attempt < attempts || status === 'unknown') expect(env.getResult()?.status).toBe('running')
      await env.finishDelivery({ claim, result: { resultId: random.id() } })
      expect(env.getResult()).toBeUndefined()
    }
    await env.claimDelivery({ run })
    expect(env.getClaim()).toBeUndefined()
    await env.receiveComment({ comment: event })
    expect(env.getReceived()).toEqual([])
    expect(await env.getDeliveries({ id: run.id })).toMatchObject([{ attempts, status }])
  }
})

for (const [operation, change, newRuns] of [
  ['disable', { type: 'toggle', enabled: false }, 1],
  ['archive', { type: 'archiveAutomation' }, 0],
] as const) {
  test.concurrent(`${operation} stops pending, in-flight and waiting conversations and prevents replay`, async () => {
    const env = new TestEnv()
    await env.setupTenant()

    const { event, message } = pricingEvents()
    const { steps, stepNames } = emailRequest
    const key = await env.setupAutomation({ steps, approval: { input: event.text, replies: [random.email()] } })
    const waiting = await env.receiveComment({ comment: event })
    expect(await env.getStepIndex({ id: waiting.id })).toBe(stepNames.askForEmailDm)
    const prompt = await env.claimDelivery({ run: waiting })
    await env.finishDelivery({ claim: prompt, result: { resultId: random.id() } })
    expect(await env.getStepIndex({ id: waiting.id })).toBe(stepNames.waitForEmailDm)
    const pending = await env.receiveComment({ comment: pricingEvents().event })
    const active = await env.receiveComment({ comment: pricingEvents().event })
    const sending = await env.claimDelivery({ run: active })
    expect(env.getClaim()).toBeDefined()
    const result = await env.applyChange({ change: { ...key, ...change } })
    const disabled = { ...event, eventId: random.eventId() }
    await env.receiveComment({ comment: disabled })
    expect(env.getReceived()).toEqual([])
    const enable = { ...key, type: 'toggle', enabled: true }
    if (operation === 'disable') await env.applyChange({ change: enable })
    if (operation === 'archive') {
      env.checkConflicts({ items: result.automations, rule: trigger })
      expect(env.getMatches()).toEqual([])
      await env.tryChange({ change: { ...key, type: 'automation', draft_config } })
      expect(env.getError()).toMatchObject({ message: expect.stringContaining('read-only') })
      await env.tryChange({ change: enable })
      expect(env.getError()).toMatchObject({ message: expect.stringContaining('read-only') })
      await env.tryChange({ change: { type: 'removeTenant' } })
      expect(env.getError()).toMatchObject({ message: expect.stringContaining('cannot be deleted') })
      await env.tryDeleteAutomation({ id: key.id })
      expect(env.getError()).toMatchObject({ message: expect.stringContaining('Archive') })
    }
    for (const comment of [event, disabled]) {
      await env.receiveComment({ comment })
      expect(env.getReceived()).toEqual([])
    }
    await env.receiveDm({ dm: message })
    expect(env.getReceived()).toEqual([])
    await env.claimDelivery({ run: pending })
    expect(env.getClaim()).toBeUndefined()
    await env.finishDelivery({ claim: sending, result: { resultId: random.id() } })
    expect(env.getResult()).toBeUndefined()
    expect(await env.getConversations()).toMatchObject(Array(3).fill({ status: 'cancelled', expires_at: null }))
    expect(await env.getStepIndex({ id: waiting.id })).toBe(stepNames.waitForEmailDm)
    await env.receiveComment({ comment: { ...event, eventId: random.eventId() } })
    expect(env.getReceived()).toHaveLength(newRuns)
  })
}

test.concurrent('routes verified accounts independently of handles and prevents reassignment', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const { event } = pricingEvents()
  await env.setupAutomation({ steps: pricingFlow.steps, approval: { input: event.text, replies: [random.email()] } })
  const { tenant_id: tenantId } = env.getProfile()
  await env.tryReceiveComment({ comment: event })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('not linked') })
  for (const accountId of [random.accountId(), null]) {
    await env.trySetAccount({ accountId })
    expect(env.getError()).toMatchObject({ code: '23514' })
  }
  await env.tryLinkAccount({ tenantId, accountId: random.accountId() })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('already linked') })
  const other = await env.createProfile({ linked: false })
  await env.tryLinkAccount({ tenantId: other.tenant_id, accountId: `account-${tenantId}` })
  expect(env.getError()).toMatchObject({ code: '23505' })
  await env.applyChange({ change: { type: 'tenant', name: 'Changed', handle: random.username() } })
  await env.receiveComment({ comment: event })
  expect(env.getReceived()).toMatchObject([{ tenant_id: tenantId }])
})

test.concurrent('schema enforces ownership, a single wait, lifecycle constraints and delivery bounds', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const { event } = pricingEvents()
  const { steps, stepNames } = emailRequest
  const { id } = await env.setupAutomation({ steps, approval: { input: event.text, replies: [random.email()] } })
  const started = await env.receiveComment({ comment: event })
  expect(await env.getStepIndex({ id: started.id })).toBe(stepNames.askForEmailDm)
  const claim = await env.claimDelivery({ run: started })
  const run = await env.finishDelivery({ claim, result: { resultId: random.id() } })
  expect(env.getResult()).toMatchObject({
    status: 'waiting',
    step_index: stepNames.waitForEmailDm,
    expires_at: expect.any(Date),
  })
  await env.violateConstraints({ id, run, stepNames })

  expect(env.getDuplicateWait()).toMatchObject({
    code: '23505',
    constraint: 'one_active_conversation',
  })
  expect(env.getMissingOrigin()).toMatchObject({ code: '23503', constraint: 'originating_interaction' })
  expect(env.getInvalidInteraction()).toMatchObject({ code: '23514' })
  expect(env.getForeignAutomation()).toMatchObject({ code: '23503', constraint: 'conversation_automation' })
  expect(env.getInvalidConversations()).toEqual(Array(4).fill(expect.objectContaining({ code: '23514' })))
  expect(env.getInvalidActions()).toEqual(Array(5).fill(expect.objectContaining({ code: '23514' })))
  expect(env.getInvalidDeliveries()).toEqual(Array(7).fill(expect.objectContaining({ code: '23514' })))
  expect(env.getInvalidArchive()).toMatchObject({ code: '23514' })
  expect(env.getStatus()).toBe('waiting')
  expect(env.getTables()).toEqual([
    'actions',
    'automations',
    'conversations',
    'dead_letters',
    'interactions',
    'sandbox_events',
    'sandbox_results',
    'sandbox_sessions',
    'tenants',
  ])
  expect(env.getAuditColumns()).toEqual(Array(9).fill(expect.arrayContaining(['created_at', 'updated_at'])))
  expect(env.getObsoleteColumns()).toEqual([])
  expect(env.getIndexes()).toEqual(
    expect.arrayContaining(['one_active_conversation', 'conversation_expiration', 'active_automation_conversations']),
  )
})

test.concurrent('expiration closes in-flight work without guessing delivery or accepting late receipts', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const { steps, stepNames } = emailRequest
  const { event } = pricingEvents()
  await env.setupAutomation({ steps, approval: { input: event.text, replies: [random.email()] } })
  const run = await env.receiveComment({ comment: event })
  const { id } = run
  expect(await env.getStepIndex({ id })).toBe(stepNames.askForEmailDm)
  const claim = await env.claimDelivery({ run })
  await env.expireConversation({ id })
  await env.expireWaits()
  expect(await env.getConversation({ id })).toMatchObject({
    created_at: run.created_at,
    status: 'expired',
    finished_at: expect.any(Date),
    expires_at: null,
  })
  expect(await env.getUpdatedAt({ id })).toBeGreaterThan(run.created_at.getTime())
  expect(await env.getDeliveries({ id })).toMatchObject([{ status: 'unknown' }])
  await env.finishDelivery({ claim, result: { resultId: random.id() } })
  expect(env.getResult()).toBeUndefined()
  await env.claimDelivery({ run })
  expect(env.getClaim()).toBeUndefined()
})

test.concurrent('upgrades boolean flags, active drafts and legacy waits without replaying deliveries', async () => {
  const env = new TestEnv()

  await env.upgradeLegacyWaits({ ...pricingEvents(), prompt: pricingFlow.stepNames.askForEmailDm })

  expect(env.getAutomations()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: env.getLegacyAutomationId(),
        active_config: draft_config,
        enabled_at: activation,
        approved_at: null,
      }),
      expect.objectContaining({
        enabled_at: null,
        approved_at: expect.any(String),
        archived_at: null,
        last_enabled_at: activation,
      }),
      expect.objectContaining({ enabled_at: null, archived_at: expect.any(String) }),
    ]),
  )
  expect(env.getRaw()).toEqual([])
  expect(env.getCancelledWaits()).toHaveLength(2)
  expect(env.getMigratedStatuses()).toEqual(['running', 'cancelled'])
  expect(env.getDuplicateClaim()).toBeUndefined()
  expect(env.getUnverifiedReply()).toMatchObject({ message: expect.stringContaining('Missing legacy prompt receipt') })
  expect(env.getVerifiedReply()).toMatchObject([
    { id: env.getLegacyWait().id, step_index: pricingFlow.stepNames.sendLinkDm },
  ])
  expect(env.getLegacyReplay()).toEqual([])
  expect(env.getCompetingStarts()).toEqual([])
  expect(env.getFresh()).toMatchObject([{ steps: draft_config.steps }])
  expect(env.getLegacyRemovalError()).toMatchObject({
    message: expect.stringContaining('cannot be deleted'),
  })
})

test.concurrent('a delayed DM cannot answer a newer prompt or start an overlapping automation', async () => {
  const env = new TestEnv()
  await env.setupTenant()
  const { steps, stepNames } = emailRequest
  const { event, message } = pricingEvents()
  await env.setupAutomation({ steps, approval: { input: event.text, replies: [random.email()] } })
  await env.setupAutomation({ steps: directFlow.steps, approval: { input: random.text(), replies: [] } })
  const run = await env.receiveComment({ comment: event })
  expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.askForEmailDm)
  const claim = await env.claimDelivery({ run })
  const resultId = random.id()
  await env.finishDelivery({ claim, result: { resultId } })
  expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.waitForEmailDm)
  const old = { ...message, occurredAt: Date.now() - 60000 }
  await env.receiveDm({ dm: old })
  expect(env.getReceived()).toEqual([])
  await env.receiveDm({ dm: { ...old, replyTo: resultId, eventId: random.eventId() } })
  expect(env.getReceived()).toEqual([])
  await env.tryDm({ dm: { ...message, replyTo: ' ', eventId: random.eventId() } })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('Invalid DM') })
  expect(await env.getInteractions()).toHaveLength(3)
  expect(await env.getInteraction({ eventId: old.eventId })).toMatchObject({
    event_type: 'dm.received',
    occurred_at: new Date(old.occurredAt),
  })
  await env.receiveDm({ dm: message })
  expect(env.getReceived()).toEqual([])
  expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.waitForEmailDm)
  await env.receiveDm({ dm: { ...message, eventId: random.eventId() } })
  expect(env.getReceived()).toMatchObject([{ id: run.id, step_index: stepNames.sendLinkDm }])
})

test.concurrent('ENA-09 replacing a version preserves open conversations until disabling cancels both versions', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const { event, message } = pricingEvents()
  const { steps, stepNames } = emailRequest
  const first = await env.setupAutomation({ steps, approval: { input: event.text, replies: [random.email()] } })
  const run = await env.receiveComment({ comment: event })
  expect(await env.getStepIndex({ id: run.id })).toBe(stepNames.askForEmailDm)
  const prompt = await env.claimDelivery({ run })
  const original = await env.finishDelivery({ claim: prompt, result: { resultId: random.id() } })
  expect(env.getResult()).toMatchObject({ status: 'waiting', step_index: stepNames.waitForEmailDm })

  const question = { ...dm, text: random.text() }
  const updated = [...steps]
  updated[stepNames.askForEmailDm] = question
  await env.applyChange({ change: { ...first, type: 'automation', draft_config: { ...draft_config, steps: updated } } })
  const next = { ...first, revision: 2 }
  await env.applyChange({
    change: { ...next, type: 'approve', runs: [{ input: event.text, replies: [message.text] }] },
  })
  await env.applyChange({ change: { ...next, type: 'toggle', enabled: true } })
  const second = pricingEvents()
  const newer = await env.receiveComment({ comment: second.event })
  expect(await env.getStepIndex({ id: newer.id })).toBe(stepNames.askForEmailDm)
  const claim = await env.claimDelivery({ run: newer })
  expect(env.getClaim()?.step).toEqual(question)
  await env.finishDelivery({ claim, result: { resultId: random.id() } })
  expect(await env.getConversations()).toMatchObject([
    original,
    { automation_revision: 2, status: 'waiting', step_index: stepNames.waitForEmailDm },
  ])
  await env.applyChange({ change: { ...next, type: 'toggle', enabled: false } })
  expect(await env.getConversations()).toMatchObject([{ status: 'cancelled' }, { status: 'cancelled' }])
  for (const dm of [message, second.message]) {
    await env.receiveDm({ dm })
    expect(env.getReceived()).toEqual([])
  }
})

test.concurrent('active revisions remain authoritative through edits, activation and archiving', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const { event } = pricingEvents()
  const { steps, stepNames } = publicFlow
  const key = await env.setupAutomation({ steps, approval: { input: event.text, replies: [] } })
  const draft = { ...draft_config, steps: [trigger, dm] }
  const { id } = key
  await env.applyChange({ change: { ...key, type: 'automation', draft_config: draft } })
  expect(env.getAutomation({ id })).toMatchObject({
    revision: 2,
    active_revision: 1,
    active_config: { steps },
    draft_config: draft,
  })
  const run = await env.receiveComment({ comment: event })
  expect(env.getReceived()).toMatchObject([{ automation_revision: 1, steps, step_index: stepNames.publicReply }])
  const next = { ...key, revision: 2 }
  await env.applyChange({ change: { ...next, type: 'approve', input: event.text } })
  await env.applyChange({ change: { ...next, type: 'toggle', enabled: true } })
  await env.receiveComment({ comment: pricingEvents().event })
  expect(env.getReceived()).toMatchObject([{ automation_revision: 2, steps: draft.steps }])
  await env.claimDelivery({ run })
  expect(env.getClaim()).toMatchObject({ step: reply, accountId: `account-${key.tenant_id}` })
  await env.applyChange({ change: { ...next, type: 'automation', draft_config } })
  await env.applyChange({ change: { ...key, revision: 3, type: 'archiveAutomation' } })
  expect(env.getAutomation({ id })).toMatchObject({
    active_config: null,
    active_revision: null,
    enabled_at: null,
    archived_at: expect.any(String),
  })
})

test.concurrent('a conflicting old account blocks the entire upgrade, then a verified mapping preserves DM history', async () => {
  const env = new TestEnv()

  const events = pricingEvents()
  const { message } = events
  await env.repairAccount(events)

  expect(env.getConflict()).toMatchObject({ message: expect.stringContaining('conflicting Instagram account') })
  expect(env.getOldAccount()).toEqual([{ account_id: message.accountId }])
  expect(env.getRepairAccountReplay()).toEqual([])
  expect(env.getResumedConversation()).toMatchObject({
    automation_revision: 1,
    event_type: 'dm.received',
    step_index: directFlow.stepNames.answerDm,
    contact_id: message.contactId,
  })
  expect(env.getMigratedActions()).toMatchObject({
    status: 'pending',
    attempted_at: null,
    retried_at: new Date(activation),
  })
  expect(env.getRepairAccountClaim()).toMatchObject({
    attempts: 3,
    accountId: message.accountId,
    attempted_at: null,
  })
})
