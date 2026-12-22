import { defaults, type Step, validate } from '@bloatato/contracts'
import { newAutomation, updateAutomation } from '@bloatato/domain/review'
import { random } from '@bloatato/testing/random'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { onTestFinished, vi } from 'vitest'
import { Console } from '../ui/console'

export class TestEnv {
  private readonly container = document.createElement('div')
  private sandbox?: PromiseWithResolvers<Response>

  setupAutomation({
    steps,
    approved = false,
    enabled = false,
    maxConversationsPerPerson = null,
  }: {
    steps: Step[]
    approved?: boolean
    enabled?: boolean
    maxConversationsPerPerson?: number | null
  }) {
    const tenant = { tenant_id: random.id(), handle: random.username(), name: 'Shop', test: true }
    const item = newAutomation(tenant.tenant_id, { ...defaults, name: 'Pricing', steps, maxConversationsPerPerson })
    if (approved) item.approved_at = new Date().toISOString()
    if (enabled) {
      item.enabled_at = item.approved_at
      item.active_config = item.draft_config
      item.active_revision = item.revision
    }
    const save = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === '/api/sandbox' && this.sandbox) return this.sandbox.promise
      if (url !== '/api/console') throw new Error(`Unexpected request to ${url}`)
      const change = validate(JSON.parse(String(init?.body)))
      if (change.type !== 'automation') throw new Error('Expected an automation edit')
      const updated = updateAutomation(item, change)
      return Response.json({
        tenants: [tenant],
        automations: [updated],
        tenant_id: tenant.tenant_id,
        automationId: item.id,
      })
    })
    document.body.append(this.container)
    const root = createRoot(this.container)
    onTestFinished(() => {
      save.mockRestore()
      root.unmount()
      this.container.remove()
    })
    flushSync(() => root.render(<Console initial={{ tenants: [tenant], automations: [item] }} />))
  }

  async saveAutomation() {
    this.clickButton({ label: 'Save' })
    await vi.waitUntil(() => this.container.querySelector('.preview-card'))
  }

  setupPendingSandboxRequest() {
    this.sandbox = Promise.withResolvers<Response>()
  }

  async failSandboxRequest() {
    this.sandbox!.resolve(Response.json({ error: 'Try again' }, { status: 503 }))
    await vi.waitUntil(() => this.container.querySelector('.phone [role="alert"]'))
  }

  getSubmitButton() {
    const button = this.container.querySelector<HTMLButtonElement>('.composer button')!
    return { label: button.textContent, busy: button.getAttribute('aria-busy'), disabled: button.disabled }
  }

  getEditorColors() {
    const header = this.container.querySelector<HTMLElement>('.page-heading')!
    return { background: header.style.background, color: header.querySelector('h1')!.style.color }
  }

  getSwatchColors({ name }: { name: string }) {
    const swatch = this.container.querySelector<HTMLElement>(`.color-picker [aria-label="${name}"]`)!
    return { background: swatch.style.background, color: swatch.style.color }
  }

  getConversationLimit() {
    return this.container.querySelector<HTMLInputElement>('input[placeholder="Unlimited"]')?.value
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
