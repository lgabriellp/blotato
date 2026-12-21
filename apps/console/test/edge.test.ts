import { commit } from '@bloatato/database'
import { openConsole } from '@bloatato/database/local'
import { expect, test, vi } from 'vitest'
import edge from '../edge'

test('the console forwards API requests unchanged and keeps job dispatch private', async () => {
  const env = new TestEnv()

  await env.forwardConsoleRequest()

  expect(env.getPrivateStatus()).toBe(404)
  expect(env.getPrivateCalls()).toBe(0)
  expect(env.getForwardedRequest()).toBe(env.getRequest())
  expect(env.getResponse()).toMatchObject({ tenants: [{ handle: env.getHandle() }] })
})

class TestEnv {
  private forwardConsoleRequestResult!: Awaited<ReturnType<typeof forwardConsoleRequest>>
  async forwardConsoleRequest() {
    this.forwardConsoleRequestResult = await forwardConsoleRequest()
  }
  getRequest = () => this.forwardConsoleRequestResult.request
  getHandle = () => this.forwardConsoleRequestResult.handle
  getPrivateStatus = () => this.forwardConsoleRequestResult.privateStatus
  getPrivateCalls = () => this.forwardConsoleRequestResult.privateCalls
  getForwardedRequest = () => this.forwardConsoleRequestResult.forwardedRequest
  getResponse = () => this.forwardConsoleRequestResult.response
}

async function forwardConsoleRequest() {
  const db = await openConsole()
  try {
    const api = vi.fn(async (request: Request) => Response.json(await commit(db, await request.json())))
    const env = { API: { fetch: api } }
    const host = 'https://console.example.org'
    const privateStatus = (await edge.fetch(new Request(`${host}/drain`, { method: 'POST' }), env)).status
    const privateCalls = api.mock.calls.length
    const handle = `shop_${crypto.randomUUID().slice(0, 8)}`
    const request = new Request(`${host}/api/console`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'tenant', name: 'Shop', handle }),
    })
    const result = await edge.fetch(request, env)
    const forwardedRequest = api.mock.calls[0][0]
    const response = await result.json()

    return { request, handle, privateStatus, privateCalls, forwardedRequest, response }
  } finally {
    await db.destroy()
  }
}
