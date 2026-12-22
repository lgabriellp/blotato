import { missingAction } from '@bloatato/contracts'
import { defineSteps, dm, incoming, link, reply, trigger, wait } from '@bloatato/testing/pricing'
import { random } from '@bloatato/testing/random'
import { expect, test } from 'vitest'
import { TestEnv } from './editor.test-env.ts'

test.concurrent('WF-01 a new automation requires an explicit trigger before any action', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  env.renderEditor({ existing: false })

  expect(env.getHtml()).toContain('Automation name')
  expect(env.getHtml()).not.toContain('Pricing guide')
  expect(env.getHtml()).toMatch(/<option[^>]*selected[^>]*>Select a trigger<\/option>/)
  expect(env.getHtml()).not.toContain('What starts this automation?')
  expect(env.getHtml()).toContain('<section class="interaction" aria-label="When"')
  expect(env.getHtml()).toContain('<aside class="inspector stack" aria-label="When"')
  expect(env.getHtml()).toContain('Starts a conversation')
  expect(env.getHtml()).toContain('The automation replies')
  expect(env.getHtml()).not.toContain('Conversation completed')
  expect(env.getHtml()).toMatch(/<button[^>]*class="add-action"[^>]*disabled/)
  expect(env.getHtml()).not.toContain('Remove When')
  expect(env.getHtml()).not.toContain('Comment keyword')
  expect(env.getHtml()).toMatch(/<button[^>]*disabled[^>]*>Save<\/button>/)
  expect(env.getDefaultSteps()).toEqual([])
  await env.save({ steps: env.getDefaultSteps() })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('When trigger') })
  await env.save({ steps: [{ kind: 'trigger', type: null }, dm] })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('Choose a trigger') })
  await env.save({ steps: [{ kind: 'trigger', type: 'comment.received', keyword: '' }, reply] })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('comment keyword') })
  await env.save({ steps: [incoming, dm] })
  expect(env.getSavedSteps()).toEqual([incoming, dm])
})

test.concurrent('the repair panel and workflow builder render only when their inputs apply', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  env.renderEditor({
    editing: true,
    repair: [
      [trigger, reply],
      [trigger, dm],
    ],
  })

  expect(env.getHtml()).toContain('Choose one sequence to keep')
  expect(env.getHtml()).toContain(reply.text)
  expect(env.getHtml()).toContain(dm.text)
  expect(env.getHtml()).not.toContain('aria-label="Workflow canvas"')
  env.renderEditor({ editing: true })
  expect(env.getHtml()).not.toContain('Choose one sequence to keep')
  expect(env.getHtml()).toContain('aria-label="Workflow canvas"')
})

test.concurrent('the editor shows only the active draft or review and renders nothing when hidden', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  env.renderEditor()

  expect(env.getHtml()).toContain('aria-label="Workflow preview"')
  expect(env.getHtml()).not.toContain('Automation name')
  expect(env.getHtml()).toContain('Unlimited conversations per person')
  expect(env.getHtml()).toContain('Instagram sandbox')
  env.renderEditor({ editing: true })
  expect(env.getHtml()).toContain('Automation name')
  expect(env.getHtml()).toContain('Max conversations per person')
  expect(env.getHtml()).toContain('Follow-up replies stay in that conversation')
  expect(env.getHtml()).toContain('Tests don’t count')
  expect(env.getHtml()).toContain('Days to wait for a reply')
  expect(env.getHtml()).not.toContain('aria-label="Workflow preview"')
  env.renderEditor({ visible: false })
  expect(env.getHtml()).toBe('')
})

test.concurrent('interaction cards show keyword issues after a trigger is set and hide missing-action hints', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const status = '<div class="wait" role="status">'
  env.renderCards({ steps: [trigger], issue: 'Check keyword' })
  expect(env.getHtml()).toContain(`${status}Check keyword</div>`)
  env.renderCards({ steps: [], issue: 'Check keyword' })
  expect(env.getHtml()).not.toContain(status)
  env.renderCards({ steps: [trigger], issue: missingAction })
  expect(env.getHtml()).not.toContain(status)
  env.renderCards({ steps: [trigger, reply] })
  expect(env.getHtml()).not.toContain(status)
})

test.concurrent('ACT-06 each trigger owns its ordered actions, including after insertion and removal', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const thanks = { ...dm, text: random.text() }
  const { steps, stepNames } = defineSteps({
    receiveComment: trigger,
    publicReply: reply,
    prompt: dm,
    waitForEmailDm: wait,
    thanks,
    link,
  })
  env.setupSteps({ steps: [trigger, dm, wait, thanks] })
  env.insertAction({ afterTrigger: stepNames.receiveComment, action: reply })
  expect(env.getSequence()).toEqual([trigger, reply, dm, wait, thanks])
  env.insertAction({ afterTrigger: stepNames.waitForEmailDm, action: link })
  env.renderCards()

  expect(env.getSequence()).toEqual([trigger, reply, dm, wait, thanks, link])
  expect(env.getGroups()).toEqual([
    { source: 0, actions: [1, 2] },
    { source: 3, actions: [4, 5] },
  ])
  expect(env.getCards()).toHaveLength(2)
  expect(env.getCard({ index: 0 })).toContain('Starts a conversation')
  expect(env.getCard({ index: 1 })).toContain('Continues the conversation')
  expect(env.getCompletions()).toHaveLength(1)
  expect(env.getCard({ index: 0 })).not.toContain('Add trigger')
  expect(env.getCard({ index: 1 })).toMatch(/class="interaction-tools".*Add trigger.*Add action/)
  expect(env.getCard({ index: 1 })).not.toMatch(/class="add-trigger"[^>]*disabled/)
  expect(env.getSources()).toEqual([
    expect.stringContaining('Comment received'),
    expect.stringContaining('DM received'),
  ])
  expect(env.getResponseCounts()).toEqual([2, 2])
  expect(env.getResponses()).toEqual(Array(2).fill(expect.not.stringContaining(' received')))
  expect(env.getButtonPositions()).toEqual([true, true])
  expect(env.getSources()).toEqual(Array(2).fill(expect.not.stringContaining('Send ')))
  env.renderCards({ steps: [trigger, reply] })
  expect(env.getHtml()).not.toMatch(/class="add-trigger"[^>]*disabled/)
  await env.save()
  expect(env.getSavedSteps()).toEqual(steps)
  env.simulate({ input: trigger.keyword! })
  expect(env.getSimulation()).toMatchObject({ stage: 'waiting', actions: [reply, dm] })
  env.simulate({ input: trigger.keyword!, replies: [random.email()] })
  expect(env.getSimulation()).toEqual({
    stage: 'complete',
    actions: [reply, dm, thanks, link],
  })
  for (const [index, remaining] of [
    [stepNames.publicReply, [trigger, dm, wait, thanks, link]],
    [stepNames.prompt, [trigger, reply]],
    [stepNames.waitForEmailDm, [trigger, reply, dm]],
    [stepNames.thanks, [trigger, reply, dm, wait, link]],
  ] as const) {
    env.setupSteps({ steps })
    env.removeStep({ index })
    expect(env.getSequence()).toEqual(remaining)
  }
})

test.concurrent('WF-12 incomplete steps prevent adding actions and triggers', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  env.renderCanvas({ steps: [{ ...trigger, keyword: ' ' }] })
  expect(env.getHtml()).toMatch(/class="add-action"[^>]*disabled/)
  env.renderCanvas({ steps: [trigger] })
  expect(env.getHtml()).not.toMatch(/class="add-action"[^>]*disabled/)
  for (const steps of [
    [trigger, { ...reply, text: ' ' }],
    [trigger, reply, { ...dm, text: '' }],
    [{ ...trigger, keyword: '' }, reply],
  ]) {
    env.renderCanvas({ steps })
    expect(env.getHtml()).toMatch(/class="add-trigger"[^>]*disabled/)
    expect(env.getHtml()).toMatch(/class="add-action"[^>]*disabled/)
  }
  const steps = [trigger, reply]
  env.renderInspector({ steps, selected: steps.length, adding: false })
  expect(env.getHtml()).toMatch(/Select a trigger.*Comment received.*DM received/)
  env.renderCanvas({ steps, selected: steps.length })
  expect(env.getHtml()).toContain('Select a trigger')
  await env.save({ steps })
  expect(env.getSavedAutomation()).toHaveProperty('automationId')
})

test.concurrent('TRG-02 and ACT-07 require a keyword and nonblank text for a selected comment reply', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  const steps = [
    { ...trigger, keyword: ' ' },
    { ...reply, text: ' ' },
  ]
  env.renderInspector({ steps, selected: 0 })

  expect(env.getHtml()).toMatch(/Comment keyword \(required\)<input[^>]*required[^>]*aria-invalid="true"/)
  env.renderInspector({ steps, selected: 1 })
  expect(env.getHtml()).toMatch(/Comment reply \(required\)<textarea[^>]*required[^>]*aria-invalid="true"/)
  await env.save({ steps: [steps[0], dm] })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('comment keyword') })
  await env.save({ steps: [trigger, steps[1], dm] })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('Comment reply is required') })
  await env.save({ steps: [trigger, dm] })
  expect(env.getSavedAutomation()).toHaveProperty('automationId')
})
