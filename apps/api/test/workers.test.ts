import { openConsole } from '@bloatato/database/local'
import { connect } from '@bloatato/database/postgres'
import { expect, test, vi } from 'vitest'
import api from '../src/edge.ts'

vi.mock('@bloatato/database/postgres', () => ({ connect: vi.fn() }))

test('Only the configured hostname reaches the console and the API never accepts job dispatch', async () => {
  const db = await openConsole()
  const destroy = db.destroy.bind(db)
  const close = vi.spyOn(db, 'destroy').mockResolvedValue()
  vi.mocked(connect).mockReturnValue(db)
  const env = { DB: { connectionString: 'hyperdrive' }, JOBS: { fetch: vi.fn() }, CONSOLE_HOST: 'console.example.org' }
  const ctx = { waitUntil: vi.fn() }
  const request = new Request('https://console.example.org/api/console', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'tenant', name: 'Shop', handle: `shop_${crypto.randomUUID().slice(0, 8)}` }),
  })
  try {
    expect((await api.fetch(request, { ...env, CONSOLE_HOST: undefined }, ctx)).status).toBe(404)
    expect((await api.fetch(new Request('https://example.org/api/console'), env, ctx)).status).toBe(404)
    expect((await api.fetch(new Request('https://example.org/drain', { method: 'POST' }), env, ctx)).status).toBe(404)
    expect(connect).not.toHaveBeenCalled()
    expect((await api.fetch(request, env, ctx)).status).toBe(200)
    expect(connect).toHaveBeenCalledWith('hyperdrive')
    expect(close).toHaveBeenCalledOnce()
  } finally {
    await destroy()
  }
})
