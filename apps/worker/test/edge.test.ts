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
  const env = new TestEnv()

  await env.drainAndSweep()

  expect(env.getDrainReadStatus()).toBe(404)
  expect(env.getInitialConnections()).toBe(0)
  expect(env.getDispatchStatus()).toBe(204)
  expect(env.getAfterDispatch()).toMatchObject([{ event_id: 'first' }])
  expect(env.getAfterSweep()).toHaveLength(2)
  expect(env.getSuccessfulCloses()).toBe(2)
  expect(env.getInvalidTokens()).toBeInstanceOf(SyntaxError)
  expect(env.getTotalCloses()).toBe(3)
})

class TestEnv {
  private drainAndSweepResult!: Awaited<ReturnType<typeof drainAndSweep>>
  async drainAndSweep() {
    this.drainAndSweepResult = await drainAndSweep()
  }
  getDrainReadStatus = () => this.drainAndSweepResult.getStatus
  getInitialConnections = () => this.drainAndSweepResult.initialConnections
  getDispatchStatus = () => this.drainAndSweepResult.dispatchStatus
  getAfterDispatch = () => this.drainAndSweepResult.afterDispatch
  getAfterSweep = () => this.drainAndSweepResult.afterSweep
  getSuccessfulCloses = () => this.drainAndSweepResult.successfulCloses
  getInvalidTokens = () => this.drainAndSweepResult.invalidTokens
  getTotalCloses = () => this.drainAndSweepResult.totalCloses
}

async function rejection(operation: Promise<unknown>) {
  try {
    await operation
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('Expected the operation to reject')
}

async function drainAndSweep() {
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
    const getStatus = (await jobs.fetch(new Request('https://internal/drain'), env)).status
    const initialConnections = vi.mocked(connect).mock.calls.length
    const dispatchStatus = (await jobs.fetch(new Request('https://internal/drain', { method: 'POST' }), env)).status
    const afterDispatch = await interactions(db, tenant_id)
    await enqueue('second')
    await jobs.scheduled({}, env)
    const afterSweep = await interactions(db, tenant_id)
    const successfulCloses = close.mock.calls.length
    const invalidTokens = await rejection(jobs.scheduled({}, { ...env, INSTAGRAM_TOKENS: '{' }))
    const totalCloses = close.mock.calls.length

    return {
      getStatus,
      initialConnections,
      dispatchStatus,
      afterDispatch,
      afterSweep,
      successfulCloses,
      invalidTokens,
      totalCloses,
    }
  } finally {
    await destroy()
  }
}
