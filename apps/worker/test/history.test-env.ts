import type { Sample, Step } from '@bloatato/contracts'
import { commit } from '@bloatato/database'
import {
  actions,
  ageHistoryCheck,
  conversations,
  expireConversations,
  seedProfile,
  setAttempt,
} from '@bloatato/database/fixtures'
import { openConsole } from '@bloatato/database/local'
import { claimAction, finishAction, receiveEvent } from '@bloatato/database/runtime'
import { type InstagramEvent, instagramGraph } from '@bloatato/instagram'
import { random } from '@bloatato/testing/random'
import { afterAll } from 'vitest'
import { reconcileDeliveries } from '../src/jobs.ts'

const db = await openConsole()
afterAll(() => db.destroy())

export const stale = new Date('2026-06-01T10:00:00.000Z')
type Client = Parameters<typeof reconcileDeliveries>[1]
type Run = Parameters<typeof actionKey>[0]
type Claim = NonNullable<Awaited<ReturnType<typeof claimAction>>>
export class TestEnv {
  private tenantId!: string
  private key!: { tenant_id: string; id: string; revision: number }
  private history: Awaited<ReturnType<typeof reconcileDeliveries>>[] = []
  private client!: Client
  private calls: string[] = []
  private lastReceipt: Awaited<ReturnType<typeof finishAction>>
  private received!: Awaited<ReturnType<typeof receiveEvent>>
  private lastClaim: Claim | undefined | null
  async setupAutomation({ steps, approval }: { steps: Step[]; approval: Sample }) {
    const tenant_id = random.id()
    this.tenantId = tenant_id
    await seedProfile(db, tenant_id, this.getAccountId(), false)
    const { automationId } = await commit(db, {
      type: 'automation',
      tenant_id,
      draft_config: { name: random.text(), cover: 0, steps },
    })
    this.key = { tenant_id, id: automationId!, revision: 1 }
    await commit(db, { ...this.key, type: 'approve', runs: [approval] })
    await commit(db, { ...this.key, type: 'toggle', enabled: true })
  }
  getAccountId() {
    return `account-${this.tenantId}`
  }
  async disable() {
    await commit(db, { ...this.key, type: 'toggle', enabled: false })
  }
  async receiveComment({ comment }: { comment: Extract<InstagramEvent, { type: 'comment.received' }> }) {
    this.received = await receiveEvent(db, { ...comment, accountId: this.getAccountId() })
    return this.received[0]
  }
  async receiveDm({ dm }: { dm: Extract<InstagramEvent, { type: 'dm.received' }> }) {
    this.received = await receiveEvent(db, { ...dm, accountId: this.getAccountId() })
    return this.received[0]
  }
  getReceived() {
    return this.received
  }
  async claimDelivery({ run }: { run: Run }) {
    this.lastClaim = await claimAction(db, actionKey(run))
    return this.lastClaim
  }
  getClaim() {
    return this.lastClaim
  }
  async recordReceipt({ claim, result }: { claim: Claim; result: Parameters<typeof finishAction>[2] }) {
    this.lastReceipt = await finishAction(db, claim, result)
    return this.lastReceipt
  }
  getReceipt() {
    return this.lastReceipt
  }
  async ageAttempt({ step }: { step?: number } = {}) {
    await setAttempt(db, this.tenantId, stale, step)
  }
  async allowLookup({ step }: { step: number }) {
    await ageHistoryCheck(db, this.tenantId, step)
  }
  async expireConversations() {
    await expireConversations(db, this.tenantId)
  }
  private lookups: Parameters<Client['lookupDelivery']>[0][] = []
  getLookups() {
    return this.lookups
  }
  setupLookup({ lookupDelivery }: { lookupDelivery: Client['lookupDelivery'] }) {
    this.client = {
      accountId: this.getAccountId(),
      lookupDelivery: (q) => {
        this.lookups.push(q)
        return lookupDelivery(q)
      },
    }
  }
  setupGraph({ request }: { request: typeof fetch }) {
    this.client = instagramGraph(this.getAccountId(), 'test-token', async (input, init) => {
      this.calls.push(`${init?.method} ${new URL(String(input)).pathname}`)
      return request(input, init)
    })
  }
  getRequests() {
    return this.calls
  }
  async reconcile({ workers = 1, accountId }: { workers?: number; accountId: string }) {
    const results = await Promise.all(
      Array.from({ length: workers }, () =>
        reconcileDeliveries(db, { accountId, lookupDelivery: this.client.lookupDelivery }),
      ),
    )
    this.history.push(results.flat())
  }
  getRecovery() {
    return this.history.at(-1)!
  }
  getUniqueConversations() {
    return new Set(this.history.flat().map((row) => row.conversation_id)).size
  }
  getActions() {
    return actions(db, this.tenantId)
  }
  getConversations() {
    return conversations(db, this.tenantId)
  }
  async getStepIndex() {
    return (await this.getConversations())[0]?.step_index
  }
}
function actionKey(run: { tenant_id: string; id: string; step_index: number }) {
  return { tenant_id: run.tenant_id, conversation_id: run.id, step_index: run.step_index }
}
