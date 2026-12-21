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
import { afterAll, expect, test } from 'vitest'
import { Console } from '../ui/console'
import { Editor } from '../ui/editor'
import { InteractionCards } from '../ui/interaction-cards'
import { StepInspector } from '../ui/step-inspector'
import { WorkflowCanvas } from '../ui/workflow-canvas'

const db = await openConsole()
afterAll(() => db.destroy())

const draft_config = readConfig(legacy)
type TestTenant = Awaited<ReturnType<typeof newTenant>>

test.concurrent('WF-01 a new automation requires an explicit trigger before any action', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.createAutomation()

  expect(env.getEditor()).toContain('Automation name')
  expect(env.getEditor()).not.toContain('Pricing guide')
  expect(env.getEditor()).toMatch(/<option[^>]*selected[^>]*>Select a trigger<\/option>/)
  expect(env.getEditor()).not.toContain('What starts this automation?')
  expect(env.getEditor()).toContain('<section class="interaction" aria-label="When"')
  expect(env.getEditor()).toContain('<aside class="inspector stack" aria-label="When"')
  expect(env.getEditor()).toContain('Starts a conversation')
  expect(env.getEditor()).toContain('The automation replies')
  expect(env.getEditor()).not.toContain('Conversation completed')
  expect(env.getEditor()).toMatch(/<button[^>]*class="add-action"[^>]*disabled/)
  expect(env.getEditor()).not.toContain('Remove When')
  expect(env.getEditor()).not.toContain('Comment keyword')
  expect(env.getEditor()).toMatch(/<button[^>]*disabled[^>]*>Save<\/button>/)
  expect(env.getDefaultSteps()).toEqual([])
  expect(env.getEmptyWorkflow()).toMatchObject({ message: expect.stringContaining('When trigger') })
  expect(env.getMissingTrigger()).toMatchObject({ message: expect.stringContaining('Choose a trigger') })
  expect(env.getMissingKeyword()).toMatchObject({ message: expect.stringContaining('comment keyword') })
  expect(env.getSavedSteps()).toEqual([incoming, dm])
})

test.concurrent('the repair panel and workflow builder render only when their inputs apply', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  env.renderRepairOptions()

  expect(env.getRepair()).toContain('Choose one sequence to keep')
  expect(env.getRepair()).toContain(reply.text)
  expect(env.getRepair()).toContain(dm.text)
  expect(env.getRepair()).not.toContain('aria-label="Workflow canvas"')
  expect(env.getCanvas()).not.toContain('Choose one sequence to keep')
  expect(env.getCanvas()).toContain('aria-label="Workflow canvas"')
})

test.concurrent('the editor shows only the active draft or review and renders nothing when hidden', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  env.renderEditorModes()

  expect(env.getReview()).toContain('aria-label="Workflow preview"')
  expect(env.getReview()).not.toContain('Automation name')
  expect(env.getDraft()).toContain('Automation name')
  expect(env.getDraft()).toContain('Max conversations per person')
  expect(env.getDraft()).toContain('Follow-up replies stay in that conversation')
  expect(env.getDraft()).toContain('Tests don’t count')
  expect(env.getDraft()).toContain('Days to wait for a reply')
  expect(env.getReview()).toContain('Unlimited conversations per person')
  expect(env.getReview()).toContain('Instagram sandbox')
  expect(env.getDraft()).not.toContain('aria-label="Workflow preview"')
  expect(env.getHidden()).toBe('')
})

test.concurrent.each([false, true])(
  'approved automations open in the sandbox and keep an explicit edit action (enabled=%s)',
  async (enabled) => {
    const env = new TestEnv()
    await env.setupTenant()

    env.previewAutomation({ enabled })

    expect(env.getLibrary()).toContain('>Preview</button>')
    expect(env.getLibrary()).toContain('title="Edit automation"')
    expect(env.getPreview()).toContain('aria-label="Instagram comment"')
    expect(env.getPreview()).not.toContain('Automation name')
  },
)

test.concurrent('the inspector shows actionable issues only after the first step', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  env.renderIssues()

  expect(env.getInvalidKeyword()).toContain(`${env.getStatus()}Check keyword</div>`)
  expect(env.getEmptyInspector()).not.toContain(env.getStatus())
  expect(env.getMissingAction()).not.toContain(env.getStatus())
  expect(env.getCompleteInspector()).not.toContain(env.getStatus())
})

test.concurrent('ACT-06 each trigger owns its ordered actions, including after insertion and removal', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.insertAndRemoveActions()

  expect(env.getSequence()).toEqual([trigger, reply, dm, wait, env.getThanks(), link])
  expect(env.getGroups()).toEqual([
    { source: 0, actions: [1, 2] },
    { source: 3, actions: [4, 5] },
  ])
  expect(env.getCards()).toHaveLength(2)
  expect(env.getFirstCard()).toContain('Starts a conversation')
  expect(env.getSecondCard()).toContain('Continues the conversation')
  expect(env.getCompletions()).toHaveLength(1)
  expect(env.getFirstCard()).not.toContain('Add trigger')
  expect(env.getSecondCard()).toMatch(/class="interaction-tools".*Add trigger.*Add action/)
  expect(env.getSecondCard()).not.toMatch(/class="add-trigger"[^>]*disabled/)
  expect(env.getCommentOnly()).not.toMatch(/class="add-trigger"[^>]*disabled/)
  expect(env.getSources()).toEqual([
    expect.stringContaining('Comment received'),
    expect.stringContaining('DM received'),
  ])
  expect(env.getResponseCounts()).toEqual([2, 2])
  expect(env.getResponses()).toEqual(Array(2).fill(expect.not.stringContaining(' received')))
  expect(env.getButtonPositions()).toEqual([true, true])
  expect(env.getWithoutReply()).toEqual([trigger, dm, wait, env.getThanks(), link])
  expect(env.getWithoutPrompt()).toEqual([trigger, reply])
  expect(env.getWithoutWait()).toEqual([trigger, reply, dm])
  expect(env.getWithoutThanks()).toEqual([trigger, reply, dm, wait, link])
  expect(env.getSimulation()).toMatchObject({ stage: 'waiting', actions: [reply, dm] })
  expect(env.getCompleted()).toEqual({
    stage: 'complete',
    actions: [reply, dm, env.getThanks(), link],
  })
  expect(env.getSources()).toEqual(Array(2).fill(expect.not.stringContaining('Send ')))
})

test.concurrent('WF-12 finish each step before extending it and select the new action instead of its trigger', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.extendWorkflow()

  expect(env.getEmptyKeyword()).toMatch(/class="add-action"[^>]*disabled/)
  expect(env.getConfiguredTrigger()).not.toMatch(/class="add-action"[^>]*disabled/)
  expect(env.getIncompleteSteps()).toEqual(Array(3).fill(expect.stringMatching(/class="add-trigger"[^>]*disabled/)))
  expect(env.getSelected()).toHaveLength(1)
  expect(env.getPending()).toMatch(/aria-pressed="true"[^>]*>.*<strong>New action<\/strong>/)
  expect(env.getNewAction()).toMatch(/<select[^>]*autofocus/i)
  expect(env.getNewTrigger()).toMatch(/Select a trigger.*Comment received.*DM received/)
  expect(env.getTriggerSelection()).toContain('Select a trigger')
  expect(env.getSavedAutomation()).toHaveProperty('automationId')
  expect(env.getIncompleteSteps()).toEqual(Array(3).fill(expect.stringMatching(/class="add-action"[^>]*disabled/)))
})

test.concurrent('TRG-02 and ACT-07 require a keyword and nonblank text for a selected comment reply', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.editComment()

  expect(env.getKeywordField()).toMatch(/Comment keyword \(required\)<input[^>]*required[^>]*aria-invalid="true"/)
  expect(env.getReplyField()).toMatch(/Comment reply \(required\)<textarea[^>]*required[^>]*aria-invalid="true"/)
  expect(env.getKeywordError()).toMatchObject({ message: expect.stringContaining('comment keyword') })
  expect(env.getBlankReply()).toMatchObject({ message: expect.stringContaining('Comment reply is required') })
  expect(env.getValidAutomation()).toHaveProperty('automationId')
})

class TestEnv {
  private tenant!: Awaited<ReturnType<typeof newTenant>>
  async setupTenant() {
    this.tenant = await newTenant()
  }
  private createAutomationResult!: Awaited<ReturnType<typeof createAutomation>>
  async createAutomation() {
    this.createAutomationResult = await createAutomation(this.tenant)
  }
  getEditor = () => this.createAutomationResult.editor
  getDefaultSteps = () => this.createAutomationResult.defaultSteps
  getEmptyWorkflow = () => this.createAutomationResult.emptyWorkflow
  getMissingTrigger = () => this.createAutomationResult.missingTrigger
  getMissingKeyword = () => this.createAutomationResult.missingKeyword
  getSavedSteps = () => this.createAutomationResult.savedSteps

  private renderRepairOptionsResult!: ReturnType<typeof renderRepairOptions>
  renderRepairOptions() {
    this.renderRepairOptionsResult = renderRepairOptions(this.tenant)
  }
  getRepair = () => this.renderRepairOptionsResult.repair
  getCanvas = () => this.renderRepairOptionsResult.canvas

  private renderEditorModesResult!: ReturnType<typeof renderEditorModes>
  renderEditorModes() {
    this.renderEditorModesResult = renderEditorModes(this.tenant)
  }
  getReview = () => this.renderEditorModesResult.review
  getDraft = () => this.renderEditorModesResult.draft
  getHidden = () => this.renderEditorModesResult.hidden

  private previewAutomationResult!: ReturnType<typeof previewAutomation>
  previewAutomation(options: { enabled: boolean }) {
    this.previewAutomationResult = previewAutomation(this.tenant, options)
  }
  getLibrary = () => this.previewAutomationResult.library
  getPreview = () => this.previewAutomationResult.preview

  private renderIssuesResult!: ReturnType<typeof renderIssues>
  renderIssues() {
    this.renderIssuesResult = renderIssues(this.tenant)
  }
  getStatus = () => this.renderIssuesResult.status
  getInvalidKeyword = () => this.renderIssuesResult.invalidKeyword
  getEmptyInspector = () => this.renderIssuesResult.emptyInspector
  getMissingAction = () => this.renderIssuesResult.missingAction
  getCompleteInspector = () => this.renderIssuesResult.completeInspector

  private insertAndRemoveActionsResult!: Awaited<ReturnType<typeof insertAndRemoveActions>>
  async insertAndRemoveActions() {
    this.insertAndRemoveActionsResult = await insertAndRemoveActions(this.tenant)
  }
  getThanks = () => this.insertAndRemoveActionsResult.thanks
  getSequence = () => this.insertAndRemoveActionsResult.sequence
  getGroups = () => this.insertAndRemoveActionsResult.groups
  getCards = () => this.insertAndRemoveActionsResult.cards
  getFirstCard = () => this.insertAndRemoveActionsResult.firstCard
  getSecondCard = () => this.insertAndRemoveActionsResult.secondCard
  getCompletions = () => this.insertAndRemoveActionsResult.completions
  getCommentOnly = () => this.insertAndRemoveActionsResult.commentOnly
  getSources = () => this.insertAndRemoveActionsResult.sources
  getResponseCounts = () => this.insertAndRemoveActionsResult.responseCounts
  getResponses = () => this.insertAndRemoveActionsResult.responses
  getButtonPositions = () => this.insertAndRemoveActionsResult.buttonPositions
  getWithoutReply = () => this.insertAndRemoveActionsResult.withoutReply
  getWithoutPrompt = () => this.insertAndRemoveActionsResult.withoutPrompt
  getWithoutWait = () => this.insertAndRemoveActionsResult.withoutWait
  getWithoutThanks = () => this.insertAndRemoveActionsResult.withoutThanks
  getSimulation = () => this.insertAndRemoveActionsResult.simulation
  getCompleted = () => this.insertAndRemoveActionsResult.completed

  private extendWorkflowResult!: Awaited<ReturnType<typeof extendWorkflow>>
  async extendWorkflow() {
    this.extendWorkflowResult = await extendWorkflow(this.tenant)
  }
  getEmptyKeyword = () => this.extendWorkflowResult.emptyKeyword
  getConfiguredTrigger = () => this.extendWorkflowResult.configuredTrigger
  getIncompleteSteps = () => this.extendWorkflowResult.incompleteSteps
  getSelected = () => this.extendWorkflowResult.selected
  getPending = () => this.extendWorkflowResult.pending
  getNewAction = () => this.extendWorkflowResult.newAction
  getNewTrigger = () => this.extendWorkflowResult.newTrigger
  getTriggerSelection = () => this.extendWorkflowResult.triggerSelection
  getSavedAutomation = () => this.extendWorkflowResult.savedAutomation

  private editCommentResult!: Awaited<ReturnType<typeof editComment>>
  async editComment() {
    this.editCommentResult = await editComment(this.tenant)
  }
  getKeywordField = () => this.editCommentResult.keywordField
  getReplyField = () => this.editCommentResult.replyField
  getKeywordError = () => this.editCommentResult.missingKeyword
  getBlankReply = () => this.editCommentResult.blankReply
  getValidAutomation = () => this.editCommentResult.validAutomation
}

async function newTenant() {
  const handle = `shop_${crypto.randomUUID().slice(0, 8)}`
  const { tenant_id } = await commit(db, { type: 'tenant', name: 'Shop', handle })
  await linkInstagramAccount(db, tenant_id, `account-${tenant_id}`)
  return { tenant_id, name: 'Shop', handle, test: false }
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

async function createAutomation(tenant: TestTenant) {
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

  const defaultSteps = defaults.steps
  const create = (steps: unknown[]) =>
    commit(db, {
      type: 'automation',
      tenant_id: tenant.tenant_id,
      draft_config: { ...defaults, name: 'Welcome', steps },
    })
  const emptyWorkflow = await rejection(create(defaults.steps))
  const missingTrigger = await rejection(create([{ kind: 'trigger', type: null }, dm]))
  const missingKeyword = await rejection(create([{ kind: 'trigger', type: 'comment.received', keyword: '' }, reply]))
  const saved = await create([incoming, dm])
  const savedSteps = saved.automations.find((a) => a.id === saved.automationId)?.draft_config.steps

  return { editor: html, defaultSteps, emptyWorkflow, missingTrigger, missingKeyword, savedSteps }
}

function renderRepairOptions(tenant: TestTenant) {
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

  const normal = render()

  return { repair: broken, canvas: normal }
}

function renderEditorModes(tenant: TestTenant) {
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

  const draft = render(true)

  const hidden = render(false, false)

  return { review, draft, hidden }
}

function previewAutomation(tenant: TestTenant, { enabled }: { enabled: boolean }) {
  const approved_at = new Date().toISOString()
  const approved = { ...newAutomation(tenant.tenant_id, draft_config), approved_at }
  const active = { ...approved, enabled_at: approved_at, active_revision: 1, active_config: draft_config }
  let item = approved
  if (enabled) item = active
  const initial = { tenants: [tenant], automations: [item] }
  const library = renderToStaticMarkup(createElement(Console, { initial }))

  const preview = renderToStaticMarkup(
    createElement(Console, {
      initial,
      preview: { item, page: 'Editor', save: async () => ({ ...initial, tenant_id: tenant.tenant_id }) },
    }),
  )

  return { library, preview }
}

function renderIssues(tenant: TestTenant) {
  function render(sequence: Step[], issue?: string) {
    return renderToStaticMarkup(
      createElement(InteractionCards, { tenant, items: [], cover: 0, sequence, issue, change() {} }),
    )
  }
  const status = '<div class="wait" role="status">'
  const invalidKeyword = render([trigger], 'Check keyword')
  const emptyInspector = render([], 'Check keyword')
  const observedMissingAction = render([trigger], missingAction)
  const completeInspector = render([trigger, reply])

  return { status, invalidKeyword, emptyInspector, missingAction: observedMissingAction, completeInspector }
}

async function insertAndRemoveActions(tenant: TestTenant) {
  const sources = []
  const responseCounts = []
  const responses = []
  const buttonPositions = []

  const thanks: Action = { kind: 'action', type: 'dm.send', text: 'Thank you!' }
  const sequence: Step[] = [trigger, dm, wait, thanks]
  sequence.splice(actionPosition(sequence, 0), 0, reply)
  sequence.splice(actionPosition(sequence, 3), 0, link)

  const groups = interactionGroups(sequence)
  const html = renderToStaticMarkup(
    createElement(InteractionCards, { tenant, items: [], cover: 0, sequence, change() {} }),
  )
  const cards = html.split('<div class="source">').slice(1)

  const firstCard = cards[0]
  const secondCard = cards[1]
  const completions = html.match(/Conversation completed/g)

  const commentOnly = renderToStaticMarkup(
    createElement(InteractionCards, { tenant, items: [], cover: 0, sequence: [trigger, reply], change() {} }),
  )

  for (const card of cards) {
    const [source, actions] = card.split('</section>')[0].split('<div class="responses">')
    sources.push(source)

    responseCounts.push(actions.match(/class="response"/g)?.length)
    responses.push(actions)
    buttonPositions.push(actions.lastIndexOf('class="add-action"') > actions.lastIndexOf('class="response"'))
  }
  const withoutReply = removeStep(sequence, 1)
  const withoutPrompt = removeStep(sequence, 2)
  const withoutWait = removeStep(sequence, 3)
  const withoutThanks = removeStep(sequence, 4)
  const { automationId, automations } = await commit(db, {
    type: 'automation',
    tenant_id: tenant.tenant_id,
    draft_config: { ...draft_config, steps: sequence },
  })
  const saved = automations.find((a) => a.id === automationId)!.draft_config.steps
  const simulation = simulate(tenant, saved, 'pricing')
  const observedCompleted = simulate(tenant, saved, 'pricing', ['mia@example.org'])

  return {
    thanks,
    sequence,
    groups,
    cards,
    firstCard,
    secondCard,
    completions,
    commentOnly,
    sources,
    responseCounts,
    responses,
    buttonPositions,
    withoutReply,
    withoutPrompt,
    withoutWait,
    withoutThanks,
    simulation,
    completed: observedCompleted,
  }
}

async function extendWorkflow(tenant: TestTenant) {
  const incompleteSteps = []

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
  const emptyKeyword = canvas([{ ...trigger, keyword: ' ' }])
  const configuredTrigger = canvas([trigger])
  for (const sequence of [
    [trigger, { ...reply, text: ' ' }],
    [trigger, reply, { ...dm, text: '' }],
    [{ ...trigger, keyword: '' }, reply],
  ]) {
    const html = canvas(sequence)
    incompleteSteps.push(html)
  }
  const sequence = [trigger, reply]
  const pending = canvas(sequence, true)
  const observedSelected = pending.match(/aria-pressed="true"/g)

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
  const newAction = inspector(0, true)
  const newTrigger = inspector(2)
  const triggerSelection = canvas(sequence, false, 2)
  const change = { type: 'automation', tenant_id: tenant.tenant_id, draft_config: { ...draft_config, steps: sequence } }
  const savedAutomation = await commit(db, change)

  return {
    emptyKeyword,
    configuredTrigger,
    incompleteSteps,
    selected: observedSelected,
    pending,
    newAction,
    newTrigger,
    triggerSelection,
    savedAutomation,
  }
}

async function editComment(tenant: TestTenant) {
  const sequence: Step[] = [
    { ...trigger, keyword: ' ' },
    { ...reply, text: ' ' },
  ]
  const fields = (selected: number) =>
    renderToStaticMarkup(createElement(StepInspector, { sequence, cover: 0, selected, change() {}, select() {} }))
  const keywordField = fields(0)
  const replyField = fields(1)
  const save = (steps: Step[]) =>
    commit(db, { type: 'automation', tenant_id: tenant.tenant_id, draft_config: { ...draft_config, steps } })
  const missingKeyword = await rejection(save([sequence[0], dm]))
  const blankReply = await rejection(save([trigger, sequence[1], dm]))
  const validAutomation = await save([trigger, dm])

  return { keywordField, replyField, missingKeyword, blankReply, validAutomation }
}
