import { type Action, defaults, type Step, workflowIssue } from '@bloatato/contracts'
import { commit } from '@bloatato/database'
import { readConfig } from '@bloatato/database/legacy'
import { openConsole } from '@bloatato/database/local'
import { linkInstagramAccount } from '@bloatato/database/runtime'
import { actionPosition, interactionGroups, removeStep } from '@bloatato/domain/interactions'
import { newAutomation } from '@bloatato/domain/review'
import { simulate } from '@bloatato/domain/simulation'
import { legacy } from '@bloatato/testing/pricing'
import { random } from '@bloatato/testing/random'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll } from 'vitest'
import { Editor } from '../ui/editor'
import { InteractionCards } from '../ui/interaction-cards'
import { StepInspector } from '../ui/step-inspector'
import { WorkflowCanvas } from '../ui/workflow-canvas'

const db = await openConsole()
afterAll(() => db.destroy())

const draft_config = readConfig(legacy)

export class TestEnv {
  private tenant!: Awaited<ReturnType<typeof newTenant>>
  async setupTenant() {
    this.tenant = await newTenant()
  }

  private html = ''
  private sequence: Step[] = []
  private saved!: Awaited<ReturnType<typeof commit>>
  private failure: unknown
  private simulation!: ReturnType<typeof simulate>
  setupSteps({ steps }: { steps: Step[] }) {
    this.sequence = [...steps]
  }
  renderEditor({
    editing = false,
    visible = true,
    repair,
    existing = true,
  }: {
    editing?: boolean
    visible?: boolean
    repair?: Step[][]
    existing?: boolean
  } = {}) {
    let automation: import('@bloatato/contracts').Automation | undefined
    if (existing)
      automation = { ...newAutomation(this.tenant.tenant_id, draft_config), draft_config: { ...draft_config, repair } }
    const items = []
    if (automation && !repair) items.push(automation)
    this.html = renderToStaticMarkup(
      createElement(Editor, {
        tenant: this.tenant,
        items,
        automation,
        startEditing: editing,
        visible,
        busy: false,
        cancel() {},
        save() {},
        approve() {},
      }),
    )
  }
  renderCards({ steps = this.sequence, issue }: { steps?: Step[]; issue?: string } = {}) {
    this.html = renderToStaticMarkup(
      createElement(InteractionCards, {
        tenant: this.tenant,
        items: [],
        cover: 0,
        sequence: steps,
        issue,
        change() {},
      }),
    )
  }
  renderCanvas({ steps, selected = 0 }: { steps: Step[]; selected?: number }) {
    this.html = renderToStaticMarkup(
      createElement(WorkflowCanvas, {
        sequence: steps,
        selected,
        adding: false,
        issue: workflowIssue(steps),
        cover: 0,
        select() {},
        addAction() {},
        addTrigger() {},
        remove() {},
      }),
    )
  }
  renderInspector({ steps, selected, adding }: { steps: Step[]; selected: number; adding?: boolean }) {
    this.html = renderToStaticMarkup(
      createElement(StepInspector, {
        sequence: steps,
        cover: 0,
        selected,
        adding,
        autoFocus: adding === false,
        change() {},
        select() {},
      }),
    )
  }
  insertAction({ afterTrigger, action }: { afterTrigger: number; action: Action }) {
    this.sequence.splice(actionPosition(this.sequence, afterTrigger), 0, action)
  }
  removeStep({ index }: { index: number }) {
    this.sequence = removeStep(this.sequence, index)
  }
  async save({ steps = this.sequence }: { steps?: unknown[] } = {}) {
    this.failure = undefined
    try {
      this.saved = await commit(db, {
        type: 'automation',
        tenant_id: this.tenant.tenant_id,
        draft_config: { ...draft_config, steps },
      })
    } catch (error) {
      this.failure = error
    }
  }
  simulate({ input, replies = [] }: { input: string; replies?: string[] }) {
    this.simulation = simulate(this.tenant, this.getSavedSteps(), input, replies)
  }
  getHtml() {
    return this.html
  }
  getDefaultSteps() {
    return defaults.steps
  }
  getSequence() {
    return this.sequence
  }
  getGroups() {
    return interactionGroups(this.sequence)
  }
  getCards() {
    return this.html.split('<div class="source">').slice(1)
  }
  getCard({ index }: { index: number }) {
    return this.getCards()[index]
  }
  getCompletions() {
    return this.html.match(/Conversation completed/g)
  }
  getSources() {
    return this.getCards().map((card) => card.split('</section>')[0].split('<div class="responses">')[0])
  }
  getResponses() {
    return this.getCards().map((card) => card.split('</section>')[0].split('<div class="responses">')[1])
  }
  getResponseCounts() {
    return this.getResponses().map((actions) => actions.match(/class="response"/g)?.length)
  }
  getButtonPositions() {
    return this.getResponses().map(
      (actions) => actions.lastIndexOf('class="add-action"') > actions.lastIndexOf('class="response"'),
    )
  }
  getError() {
    return this.failure
  }
  getSavedAutomation() {
    if (this.failure) throw this.failure
    return this.saved
  }
  getSavedSteps() {
    const saved = this.getSavedAutomation()
    return saved.automations.find((a) => a.id === saved.automationId)!.draft_config.steps
  }
  getSimulation() {
    return this.simulation
  }
}
async function newTenant() {
  const handle = random.username()
  const { tenant_id } = await commit(db, { type: 'tenant', name: 'Shop', handle })
  await linkInstagramAccount(db, tenant_id, `account-${tenant_id}`)
  return { tenant_id, name: 'Shop', handle, test: false }
}
