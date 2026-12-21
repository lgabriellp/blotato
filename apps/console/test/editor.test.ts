import { type Action, defaults, missingAction, type Step, workflowIssue } from '@bloatato/contracts'
import { commit } from '@bloatato/database'
import { readConfig } from '@bloatato/database/legacy'
import { openConsole } from '@bloatato/database/local'
import { linkInstagramAccount } from '@bloatato/database/runtime'
import { actionPosition, interactionGroups, removeStep } from '@bloatato/domain/interactions'
import { newAutomation } from '@bloatato/domain/review'
import { simulate } from '@bloatato/domain/simulation'
import { dm, incoming, legacy, link, reply, trigger, wait } from '@bloatato/testing/pricing'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, test as base, expect } from 'vitest'
import { Console } from '../ui/console'
import { Editor } from '../ui/editor'
import { InteractionCards } from '../ui/interaction-cards'
import { StepInspector } from '../ui/step-inspector'
import { WorkflowCanvas } from '../ui/workflow-canvas'

const db = await openConsole()
afterAll(() => db.destroy())

const draft_config = readConfig(legacy)
async function newTenant() {
  const handle = `shop_${crypto.randomUUID().slice(0, 8)}`
  const { tenant_id } = await commit(db, { type: 'tenant', name: 'Shop', handle })
  await linkInstagramAccount(db, tenant_id, `account-${tenant_id}`)
  return { tenant_id, name: 'Shop', handle, test: false }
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
  expect(html).toContain('Starts a conversation')
  expect(html).toContain('The automation replies')
  expect(html).not.toContain('Conversation completed')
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

test('the repair panel and workflow builder render only when their inputs apply', ({ tenant }) => {
  const automation = newAutomation(tenant.tenant_id, draft_config)
  function render(repair?: Step[][]) {
    return renderToStaticMarkup(
      createElement(Editor, {
        tenant,
        items: [],
        automation: { ...automation, draft_config: { ...draft_config, repair } },
        startEditing: true,
        busy: false,
        cancel() {},
        approve() {},
        save() {},
      }),
    )
  }

  const broken = render([
    [trigger, reply],
    [trigger, dm],
  ])
  expect(broken).toContain('Choose one sequence to keep')
  expect(broken).toContain(reply.text)
  expect(broken).toContain(dm.text)
  expect(broken).not.toContain('aria-label="Workflow canvas"')

  const normal = render()
  expect(normal).not.toContain('Choose one sequence to keep')
  expect(normal).toContain('aria-label="Workflow canvas"')
})

test('the editor shows only the active draft or review and renders nothing when hidden', ({ tenant }) => {
  const automation = newAutomation(tenant.tenant_id, draft_config)
  function render(startEditing: boolean, visible = true) {
    return renderToStaticMarkup(
      createElement(Editor, {
        tenant,
        automation,
        items: [automation],
        startEditing,
        visible,
        busy: false,
        cancel() {},
        approve() {},
        save() {},
      }),
    )
  }

  const review = render(false)
  expect(review).toContain('aria-label="Workflow preview"')
  expect(review).not.toContain('Automation name')
  const draft = render(true)
  expect(draft).toContain('Automation name')
  expect(draft).toContain('Max conversations per person')
  expect(draft).toContain('Follow-up replies stay in that conversation')
  expect(draft).toContain('Tests don’t count')
  expect(draft).toContain('Days to wait for a reply')
  expect(review).toContain('Unlimited conversations per person')
  expect(review).toContain('Instagram sandbox')
  expect(draft).not.toContain('aria-label="Workflow preview"')
  expect(render(false, false)).toBe('')
})

test('approved automations open in the sandbox and keep an explicit edit action', ({ tenant }) => {
  const approved_at = new Date().toISOString()
  const approved = { ...newAutomation(tenant.tenant_id, draft_config), approved_at }
  const enabled = { ...approved, enabled_at: approved_at, active_revision: 1, active_config: draft_config }
  for (const item of [approved, enabled]) {
    const initial = { tenants: [tenant], automations: [item] }
    const library = renderToStaticMarkup(createElement(Console, { initial }))
    expect(library).toContain('>Preview</button>')
    expect(library).toContain('title="Edit automation"')
    const preview = renderToStaticMarkup(
      createElement(Console, {
        initial,
        preview: { item, page: 'Editor', save: async () => ({ ...initial, tenant_id: tenant.tenant_id }) },
      }),
    )
    expect(preview).toContain('aria-label="Instagram comment"')
    expect(preview).not.toContain('Automation name')
  }
})

test('the inspector shows actionable issues only after the first step', ({ tenant }) => {
  function render(sequence: Step[], issue?: string) {
    return renderToStaticMarkup(
      createElement(InteractionCards, { tenant, items: [], cover: 0, sequence, issue, change() {} }),
    )
  }
  const status = '<div class="wait" role="status">'
  expect(render([trigger], 'Check keyword')).toContain(`${status}Check keyword</div>`)
  expect(render([], 'Check keyword')).not.toContain(status)
  expect(render([trigger], missingAction)).not.toContain(status)
  expect(render([trigger, reply])).not.toContain(status)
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
  expect(cards[0]).toContain('Starts a conversation')
  expect(cards[1]).toContain('Continues the conversation')
  expect(html.match(/Conversation completed/g)).toHaveLength(1)
  expect(cards[0]).not.toContain('Add trigger')
  expect(cards[1]).toMatch(/class="interaction-tools".*Add trigger.*Add action/)
  expect(cards[1]).not.toMatch(/class="add-trigger"[^>]*disabled/)
  const commentOnly = renderToStaticMarkup(
    createElement(InteractionCards, { tenant, items: [], cover: 0, sequence: [trigger, reply], change() {} }),
  )
  expect(commentOnly).not.toMatch(/class="add-trigger"[^>]*disabled/)
  for (const [i, card] of cards.entries()) {
    const [source, actions] = card.split('</section>')[0].split('<div class="responses">')
    expect(source).toContain(['Comment received', 'DM received'][i])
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
