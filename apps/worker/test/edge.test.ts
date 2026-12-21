import { commit } from '@bloatato/database'
import { interactions } from '@bloatato/database/fixtures'
import { openConsole } from '@bloatato/database/local'
import { connect } from '@bloatato/database/postgres'
import { publish } from '@bloatato/database/queue'
import { linkInstagramAccount } from '@bloatato/database/runtime'
import { expect, test, vi } from 'vitest'
import jobs from '../src/edge.ts'

vi.mock('@bloatato/database/postgres', () => ({ connect: vi.fn() }))

test('private dispatch and the scheduled sweep both drain committed inbox events', async () => {
  const db = await openConsole()
  const destroy = db.destroy.bind(db)
  const close = vi.spyOn(db, 'destroy').mockResolvedValue()
  vi.mocked(connect).mockReturnValue(db)
  const env = { DB: { connectionString: 'hyperdrive' } }
  try {
    const { tenant_id } = await commit(db, { type: 'tenant', name: 'North', handle: 'north' })
    const accountId = crypto.randomUUID()
    await linkInstagramAccount(db, tenant_id, accountId)
    const enqueue = (eventId: string) =>
      publish(db, 'inbox', {
        tenant_id,
        event: { type: 'dm.received', accountId, eventId, occurredAt: Date.now(), contactId: 'mia', text: 'hi' },
      })
    await enqueue('first')
    expect((await jobs.fetch(new Request('https://internal/drain'), env)).status).toBe(404)
    expect(connect).not.toHaveBeenCalled()
    expect((await jobs.fetch(new Request('https://internal/drain', { method: 'POST' }), env)).status).toBe(204)
    expect(await interactions(db, tenant_id)).toMatchObject([{ event_id: 'first' }])
    await enqueue('second')
    await jobs.scheduled({}, env)
    expect(await interactions(db, tenant_id)).toHaveLength(2)
    expect(close).toHaveBeenCalledTimes(2)
    await expect(jobs.scheduled({}, { ...env, INSTAGRAM_TOKENS: '{' })).rejects.toThrow(SyntaxError)
    expect(close).toHaveBeenCalledTimes(3)
  } finally {
    await destroy()
  }
})
