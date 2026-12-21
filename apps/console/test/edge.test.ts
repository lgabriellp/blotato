import { commit } from '@bloatato/database'
import { openConsole } from '@bloatato/database/local'
import { expect, test, vi } from 'vitest'
import edge from '../edge'

test('the console forwards API requests unchanged and keeps job dispatch private', async () => {
  const db = await openConsole()
  try {
    const api = vi.fn(async (request: Request) => Response.json(await commit(db, await request.json())))
    const env = { API: { fetch: api } }
    const host = 'https://console.example.org'
    expect((await edge.fetch(new Request(`${host}/drain`, { method: 'POST' }), env)).status).toBe(404)
    expect(api).not.toHaveBeenCalled()
    const handle = `shop_${crypto.randomUUID().slice(0, 8)}`
    const request = new Request(`${host}/api/console`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'tenant', name: 'Shop', handle }),
    })
    const result = await edge.fetch(request, env)
    expect(api.mock.calls[0][0]).toBe(request)
    expect(await result.json()).toMatchObject({ tenants: [{ handle }] })
  } finally {
    await db.destroy()
  }
})
