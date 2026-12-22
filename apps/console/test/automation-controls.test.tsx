// @vitest-environment happy-dom
import { dm, incoming, reply, trigger } from '@bloatato/testing/pricing'
import { expect, test } from 'vitest'
import { TestEnv } from './automation-controls.test-env.tsx'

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
