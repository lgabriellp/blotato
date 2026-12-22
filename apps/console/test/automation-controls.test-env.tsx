import { defaults, type Step } from '@bloatato/contracts'
import { newAutomation } from '@bloatato/domain/review'
import { random } from '@bloatato/testing/random'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { onTestFinished } from 'vitest'
import { Console } from '../ui/console'

export class TestEnv {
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
    const tenant = { tenant_id: random.id(), handle: random.username(), name: 'Shop', test: true }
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
