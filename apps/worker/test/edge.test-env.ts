import { commit } from '@bloatato/database'
import { interactions } from '@bloatato/database/fixtures'
import { openConsole } from '@bloatato/database/local'
import { connect } from '@bloatato/database/postgres'
import { publish } from '@bloatato/database/queue'
import { linkInstagramAccount } from '@bloatato/database/runtime'
import { type EventId, random } from '@bloatato/testing/random'
import { onTestFinished, vi } from 'vitest'
import jobs from '../src/edge.ts'

vi.mock('@bloatato/database/postgres', () => ({ connect: vi.fn() }))

export class TestEnv {
  private db!: Awaited<ReturnType<typeof openConsole>>
  private tenant_id!: string
  private accountId!: string
  private close!: ReturnType<typeof vi.fn>
  private status!: number
  private error: unknown
  private settings = { DB: { connectionString: 'hyperdrive' } }
  async setupTenant({ accountId = random.accountId() }: { accountId?: string } = {}) {
    this.db = await openConsole()
    onTestFinished(this.db.destroy.bind(this.db))
    this.close = vi.spyOn(this.db, 'destroy').mockResolvedValue()
    vi.mocked(connect).mockReturnValue(this.db)
    const { tenant_id } = await commit(this.db, { type: 'tenant', name: 'North', handle: random.username() })
    this.tenant_id = tenant_id
    this.accountId = accountId
    await linkInstagramAccount(this.db, this.tenant_id, this.accountId)
  }
  async enqueueDm({ eventId = random.eventId() }: { eventId?: EventId } = {}) {
    await publish(this.db, 'inbox', {
      tenant_id: this.tenant_id,
      event: {
        type: 'dm.received',
        accountId: this.accountId,
        eventId,
        occurredAt: Date.now(),
        contactId: random.contactId(),
        text: random.text(),
      },
    })
  }
  async dispatch({ method }: { method: 'GET' | 'POST' }) {
    this.status = (await jobs.fetch(new Request('https://internal/drain', { method }), this.settings)).status
  }
  async sweep({ tokens }: { tokens?: string } = {}) {
    this.error = undefined
    try {
      await jobs.scheduled({}, { ...this.settings, INSTAGRAM_TOKENS: tokens })
    } catch (error) {
      this.error = error
    }
  }
  getStatus() {
    return this.status
  }
  getConnections() {
    return vi.mocked(connect).mock.calls.length
  }
  getCloses() {
    return this.close.mock.calls.length
  }
  getError() {
    return this.error
  }
  getInteractions() {
    return interactions(this.db, this.tenant_id)
  }
}
