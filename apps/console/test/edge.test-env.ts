import { commit } from '@bloatato/database'
import { openConsole } from '@bloatato/database/local'
import { onTestFinished, vi } from 'vitest'
import edge from '../edge'

export class TestEnv {
  private db!: Awaited<ReturnType<typeof openConsole>>
  private api = vi.fn(async (request: Request) => Response.json(await commit(this.db, await request.json())))
  private response!: Response
  async setupDatabase() {
    this.db = await openConsole()
    onTestFinished(() => this.db.destroy())
  }
  async post({ path, body }: { path: string; body?: object }) {
    const request = new Request(`https://console.example.org${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    this.response = await edge.fetch(request, { API: { fetch: this.api } })
    return request
  }
  getStatus() {
    return this.response.status
  }
  getRequests() {
    return this.api.mock.calls
  }
  getForwardedRequest() {
    return this.api.mock.calls[0][0]
  }
  getResponse() {
    return this.response.clone().json()
  }
}
