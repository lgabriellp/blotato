// @vitest-environment happy-dom
import { dm, incoming, reply, trigger } from '@bloatato/testing/pricing'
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
  expect(env.getScreenText()).not.toContain('Approve')
  expect(env.getScreenText()).not.toContain('Next')
  expect(env.getPhoneText()).not.toContain(dm.text)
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
    env.clickButton({ label: 'Use sample' })

    env.clickButton({ label })
    expect(env.getSubmitButton()).toEqual({ label: pending, busy: 'true', disabled: true })

    await env.failSandboxRequest()
    expect(env.getSubmitButton()).toEqual({ label, busy: 'false', disabled: false })
  },
)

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
