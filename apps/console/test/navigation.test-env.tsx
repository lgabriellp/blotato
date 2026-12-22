import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { onTestFinished, vi } from 'vitest'
import Page from '../app/page'

export class TestEnv {
  private readonly container = document.createElement('div')
  private readonly replace = vi.fn()
  private readonly requests: string[] = []
  private readonly root = createRoot(this.container)

  constructor() {
    vi.stubGlobal('localStorage', new Storage())
    vi.stubGlobal('fetch', async (path: string) => {
      this.requests.push(path)
      return Response.json({ tenants: [], automations: [] })
    })
    onTestFinished(() => {
      this.root.unmount()
      vi.unstubAllGlobals()
    })
  }

  blockStorage() {
    vi.stubGlobal('localStorage', undefined)
  }

  async visit({ hash = '' } = {}) {
    this.replace.mockClear()
    vi.stubGlobal('location', { hash, replace: this.replace, protocol: 'https:' })
    flushSync(() => this.root.render(null))
    flushSync(() => this.root.render(<Page />))
    await vi.waitUntil(() => this.getRedirect() || this.container.querySelector('.sidebar'))
  }

  getRedirect() {
    return this.replace.mock.calls[0]?.[0]
  }

  getUsage() {
    return this.requests.filter((path) => path.startsWith('/api/usage/'))
  }

  getLinks() {
    return [...this.container.querySelectorAll('.sidebar a')].map((a) => [a.textContent, a.getAttribute('href')])
  }
}
