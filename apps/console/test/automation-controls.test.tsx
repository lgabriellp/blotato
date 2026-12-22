// @vitest-environment happy-dom
import { dm, incoming, link, reply, trigger, wait } from '@blotato/testing/pricing'
import { random } from '@blotato/testing/random'
import { expect, test } from 'vitest'
import { TestEnv } from './automation-controls.test-env.tsx'

test('choosing a color updates the editor header before saving', () => {
  const env = new TestEnv()
  env.setupAutomation({ steps: [incoming, dm] })
  env.clickButton({ label: 'Edit Pricing' })
  const name = 'Lavender'

  env.clickButton({ label: name })

  expect(env.getEditorColors()).toEqual(env.getSwatchColors({ name }))
})

test('LIM-04 a saved limit of one can be reset to unlimited and stays cleared when reopened', async () => {
  const env = new TestEnv()
  env.setupAutomation({ steps: [incoming, dm], maxConversationsPerPerson: 1 })
  env.clickButton({ label: 'Edit Pricing' })

  env.clickButton({ label: 'Set to unlimited' })
  await env.saveAutomation()

  expect(env.getScreenText()).toContain('Unlimited conversations per person')
  env.clickButton({ label: 'Edit' })
  expect(env.getConversationLimit()).toBe('')
})

test.each([false, true])('Preview opens the sandbox for an approved automation (enabled=%s)', (enabled) => {
  const env = new TestEnv()
  env.setupAutomation({ steps: [trigger, dm], approved: true, enabled })

  expect(env.getEditButtonTitle()).toBe('Edit automation')
  env.clickButton({ label: 'Preview' })

  expect(env.getComposerValue({ label: 'Instagram comment' })).toBe('')
  expect(env.getScreenText()).not.toContain('Automation name')
})

test.each([
  { entry: trigger, field: 'Instagram comment' },
  { entry: incoming, field: 'Instagram DM' },
])('testing a saved automation opens an empty $field composer inside the phone', ({ entry, field }) => {
  const env = new TestEnv()
  env.setupAutomation({ steps: [entry, dm] })

  env.clickButton({ label: 'Test automation' })

  expect(env.getComposerValue({ label: field })).toBe('')
  expect(env.getScreenText()).not.toContain('Use sample')
  expect(env.getScreenText()).not.toContain('Approve')
  expect(env.getScreenText()).not.toContain('Next')
  expect(env.getPhoneText()).not.toContain(dm.text)
})

test('opening a preview and starting over each assign a new guest username', () => {
  const env = new TestEnv()
  env.setupAutomation({ steps: [incoming, dm], approved: true })
  env.clickButton({ label: 'Preview' })
  const first = env.getPlayerHandle()
  expect(env.getPhoneText()).toContain(`You’re playing as ${first}`)

  env.clickButton({ label: 'Close' })
  env.clickButton({ label: 'Preview' })
  const reopened = env.getPlayerHandle()
  expect(env.getPlayerHandle()).not.toBe(first)

  env.clickButton({ label: 'Start over' })
  expect(env.getPlayerHandle()).not.toBe(reopened)
})

test('changing the test user starts the preview with the chosen username', () => {
  const env = new TestEnv()
  const username = random.username()
  env.setupAutomation({ steps: [incoming, dm] })
  env.clickButton({ label: 'Test automation' })

  env.changeTestUsername({ username })

  expect(env.getPlayerHandle()).toBe(`@${username}`)
})

test.each([
  { entry: trigger, label: 'Post', pending: 'Posting…' },
  { entry: incoming, label: 'Send', pending: 'Sending…' },
])(
  'preview shows $pending while the request is pending and restores $label for a retry',
  async ({ entry, label, pending }) => {
    const env = new TestEnv()
    env.setupAutomation({ steps: [entry, dm], approved: true })
    env.setupPendingSandboxRequest()
    env.clickButton({ label: 'Preview' })
    const player = env.getPlayerHandle()
    env.typeMessage({ text: random.text() })

    env.clickButton({ label })
    expect(env.getPlayerHandle()).toBe(`@${env.getSubmittedUsername()}`)
    expect(env.getSubmitButton()).toEqual({ label: pending, busy: 'true', disabled: true })
    expect(env.getHint()).toBe('')

    await env.failSandboxRequest()
    expect(env.getPlayerHandle()).toBe(player)
    expect(env.getSubmitButton()).toEqual({ label, busy: 'false', disabled: false })
  },
)

test('a missed comment shows the required keyword again and an approved preview offers a restart', () => {
  const env = new TestEnv()
  const keyword = random.keyword()
  env.setupAutomation({ steps: [{ ...trigger, keyword }, reply], approved: true, example: true })
  env.clickButton({ label: 'Preview' })
  expect(env.getHint()).toBe(`Leave a comment with “${keyword}”.`)

  env.typeMessage({ text: random.text() })
  env.clickButton({ label: 'Post' })
  expect(env.getHint()).toContain('That didn’t match.')
  expect(env.getHint()).toContain(keyword)

  env.typeMessage({ text: keyword })
  env.clickButton({ label: 'Post' })
  expect(env.getHint()).toContain('Start over')
  expect(env.getPhoneText()).not.toContain('Approve this version')
})

test('a comment leads to the DM thread, an email request and approval', () => {
  const env = new TestEnv()
  const keyword = random.keyword()
  env.setupAutomation({ steps: [{ ...trigger, keyword }, dm, wait, link], example: true })
  env.clickButton({ label: 'Test automation' })
  expect(env.getPlayerHandle()).toBe('@leo')
  env.typeMessage({ text: keyword })
  env.clickButton({ label: 'Post' })
  expect(env.getPhoneText()).toContain(`@leo ${keyword}`)
  expect(env.getHint()).toContain('Conversation started.')
  expect(env.getHint()).toContain('Open your DMs')

  env.openOtherThread()
  expect(env.getHint()).toContain('Send a DM with an email address.')

  env.typeMessage({ text: random.email() })
  env.clickButton({ label: 'Send' })
  expect(env.getHint()).toContain('Conversation completed')
  expect(env.getHint()).toContain('Approve this version')
})

test('WF-12 Add action focuses the picker and keeps the inserted DM selected', () => {
  const env = new TestEnv()
  env.setupAutomation({ steps: [trigger, reply], approved: true })

  env.clickButton({ label: 'Edit Pricing' })
  env.clickButton({ label: 'Add action' })

  expect(env.getSelectedSteps()).toEqual(['New action'])
  expect(env.getActionPickerFocused()).toBe(true)

  env.chooseAction({ type: 'dm.send' })

  expect(env.getSelectedSteps()).toEqual(['Send DM · 3'])
})
