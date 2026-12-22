import type { Sample, Step } from '@bloatato/contracts'
import type { InstagramEvent } from '@bloatato/instagram'
import { random } from '@bloatato/testing/random'
import { afterAll, onTestFinished } from 'vitest'
import { commit } from '../src/database.ts'
import { seedProfile, smokeSession } from '../src/fixtures.ts'
import { openConsole } from '../src/local.ts'
import { enqueueEvents, read } from '../src/queue.ts'
import { receiveEvent } from '../src/runtime.ts'

const db = await openConsole()
afterAll(() => db.destroy())

export class TestEnv {
  private session?: Awaited<ReturnType<typeof smokeSession>>
  private queries = 0
  private accepted = 0
  private messages: unknown[] = []
  private received: Awaited<ReturnType<typeof receiveEvent>> = []
  private get database() {
    return this.session?.db ?? db
  }
  async setupRoles() {
    const session = await smokeSession()
    onTestFinished(() => session.db.destroy())
    this.session = session
  }
  async useRole({ role }: { role: 'api' | 'worker' }) {
    await this.session!.setRole(role)
  }
  async setupProfile({ tenantId, accountId, test = false }: { tenantId: string; accountId: string; test?: boolean }) {
    await seedProfile(this.database, tenantId, accountId, test)
  }
  async setupAutomation({ tenantId, steps, approval }: { tenantId: string; steps: Step[]; approval: Sample }) {
    const draft_config = { name: random.text(), cover: 0, steps }
    const saved = await commit(this.database, { type: 'automation', tenant_id: tenantId, draft_config })
    const key = { tenant_id: tenantId, id: saved.automationId, revision: 1 }
    await commit(this.database, { type: 'approve', ...key, runs: [approval] })
    await commit(this.database, { type: 'toggle', ...key, enabled: true })
  }
  async receiveComment({ comment }: { comment: Extract<InstagramEvent, { type: 'comment.received' }> }) {
    this.received = await receiveEvent(this.database, comment)
    return this.received[0]
  }
  getReceived() {
    return this.received
  }
  async enqueueBatch({ events }: { events: InstagramEvent[] }) {
    this.queries = 0
    const measured = this.database.withPlugin({
      transformQuery: ({ node }) => {
        this.queries++
        return node
      },
      transformResult: async ({ result }) => result,
    })
    this.accepted = await enqueueEvents(measured, events)
  }
  async readInbox({ tenantId, count = 1 }: { tenantId: string; count?: number }) {
    for (let i = 0; i < count; i++) this.messages.push((await read(this.database, 'inbox', tenantId))?.message)
  }
  getQueryCount = () => this.queries
  getAccepted = () => this.accepted
  getMessages = () => this.messages
}
