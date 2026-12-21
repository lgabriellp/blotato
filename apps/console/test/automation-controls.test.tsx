// @vitest-environment happy-dom
import { defaults, type Step } from '@bloatato/contracts'
import { newAutomation } from '@bloatato/domain/review'
import { dm, incoming, reply, trigger } from '@bloatato/testing/pricing'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test } from 'vitest'
import { Console } from '../ui/console'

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

class TestEnv {
  private readonly container = document.createElement('div')

  setupAutomation({
    steps,
    approved = false,
    enabled = false,
  }: {
    steps: Step[]
    approved?: boolean
    enabled?: boolean
  }) {
    const tenant = { tenant_id: crypto.randomUUID(), handle: 'shop', name: 'Shop', test: true }
    const item = newAutomation(tenant.tenant_id, { ...defaults, name: 'Pricing', steps })
    if (approved) item.approved_at = new Date().toISOString()
    if (enabled) {
      item.enabled_at = item.approved_at
      item.active_config = item.draft_config
      item.active_revision = item.revision
    }
    document.body.append(this.container)
    const root = createRoot(this.container)
    onTestFinished(() => {
      root.unmount()
      this.container.remove()
    })
    flushSync(() => root.render(<Console initial={{ tenants: [tenant], automations: [item] }} />))
  }

  clickButton({ label }: { label: string }) {
    const button = [...this.container.querySelectorAll('button')].find(
      (element) => (element.getAttribute('aria-label') ?? element.textContent.trim()) === label,
    )
    if (!button) throw new Error(`Missing button ${label}`)
    flushSync(() => button.click())
  }

  chooseAction({ type }: { type: 'dm.send' | 'comment.send' }) {
    const picker = this.container.querySelector<HTMLSelectElement>('.inspector select')
    if (!picker) throw new Error('Missing action picker')
    picker.value = type
    flushSync(() => picker.dispatchEvent(new Event('change', { bubbles: true })))
  }

  getSelectedSteps() {
    return [...this.container.querySelectorAll('.node[aria-pressed="true"] strong')].map((node) => node.textContent)
  }
  getEditButtonTitle() {
    return this.container.querySelector<HTMLButtonElement>('button[aria-label="Edit Pricing"]')?.title
  }
  getActionPickerFocused() {
    return this.container.querySelector('.inspector select') === document.activeElement
  }
  getComposerValue({ label }: { label: string }) {
    return this.container.querySelector<HTMLInputElement>(`.phone form input[aria-label="${label}"]`)?.value
  }
  getScreenText() {
    return this.container.textContent
  }
  getPhoneText() {
    return this.container.querySelector('.phone')?.textContent
  }
}
