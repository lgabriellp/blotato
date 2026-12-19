import { expect, test, vi } from 'vitest'
import { openStudio } from '../lib/local'
import { connect } from '../lib/postgres'
import jobs from './jobs'
import web from './web'

vi.mock('../lib/postgres', () => ({ connect: vi.fn() }))

test('Only the configured hostname reaches the studio and the public Worker never accepts job dispatch', async () => {
  const db = await openStudio()
  const destroy = db.destroy.bind(db)
  const close = vi.spyOn(db, 'destroy').mockResolvedValue()
  vi.mocked(connect).mockReturnValue(db)
  const env = { DB: { connectionString: 'hyperdrive' }, JOBS: { fetch: vi.fn() }, STUDIO_HOST: 'studio.example.org' }
  const ctx = { waitUntil: vi.fn() }
  const request = new Request('https://studio.example.org/api/studio', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'tenant', name: 'Shop', handle: `shop_${crypto.randomUUID().slice(0, 8)}` }),
  })
  try {
    expect((await web.fetch(request, { ...env, STUDIO_HOST: undefined }, ctx)).status).toBe(404)
    expect((await web.fetch(new Request('https://example.org/api/studio'), env, ctx)).status).toBe(404)
    expect((await web.fetch(new Request('https://example.org/drain', { method: 'POST' }), env, ctx)).status).toBe(404)
    expect(connect).not.toHaveBeenCalled()
    expect((await web.fetch(request, env, ctx)).status).toBe(200)
    expect(connect).toHaveBeenCalledWith('hyperdrive')
    expect((await jobs.fetch(new Request('https://internal/drain', { method: 'POST' }), env)).status).toBe(204)
    await jobs.scheduled({}, env)
    expect(close).toHaveBeenCalledTimes(3)
  } finally {
    await destroy()
  }
})
