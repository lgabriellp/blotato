import { commit } from '@blotato/database'
import { openConsole } from '@blotato/database/local'
import { onTestFinished, vi } from 'vitest'
import edge from '../edge'

export class TestEnv {
  private db!: Awaited<ReturnType<typeof openConsole>>
  private api = vi.fn(async (request: Request) => Response.json(await commit(this.db, await request.json())))
  private response!: Response
  private readonly writeDataPoint = vi.fn()
  async setupDatabase() {
    this.db = await openConsole()
    onTestFinished(() => this.db.destroy())
  }
  async post({ path, body, origin = 'https://console.example.org' }: { path: string; body?: object; origin?: string }) {
    const request = new Request(`https://console.example.org${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify(body),
    })
    this.response = await edge.fetch(request, {
      API: { fetch: this.api },
      USAGE: { writeDataPoint: this.writeDataPoint },
    })
    return request
  }
  getUsage() {
    return this.writeDataPoint.mock.calls.map(([point]) => point)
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
