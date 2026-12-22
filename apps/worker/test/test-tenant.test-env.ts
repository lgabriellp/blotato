import type { Sample, Step } from '@bloatato/contracts'
import { commit, readConsole } from '@bloatato/database'
import { actions, conversations, interactions, makeVisible, seedProfile, setAttempt } from '@bloatato/database/fixtures'
import { openConsole } from '@bloatato/database/local'
import { connect } from '@bloatato/database/postgres'
import { pendingJobs, publish } from '@bloatato/database/queue'
import { claimAction, linkInstagramAccount, receiveEvent } from '@bloatato/database/runtime'
import { instagramGraph } from '@bloatato/instagram'
import { type EventId, random } from '@bloatato/testing/random'
import { afterEach, onTestFinished, vi } from 'vitest'
import worker from '../src/edge.ts'
import { processOutbox, runJobs } from '../src/jobs.ts'

vi.mock('@bloatato/database/postgres', () => ({ connect: vi.fn() }))

afterEach(() => vi.restoreAllMocks())
type Profile = Awaited<ReturnType<typeof createProfile>>

export class TestEnv {
  private profile!: Profile
  private readonly request = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected Meta call'))
  private readonly batches: { events: Awaited<ReturnType<typeof interactions>>; pending: number }[] = []
  async setupPrimaryProfile({ mode }: { mode: 'test' | 'live' }) {
    this.profile = await createProfile(mode === 'test', random.text())
  }
  async setupAutomation({
    mode,
    automation,
  }: {
    mode: 'test' | 'live'
    automation: { steps: Step[]; approval: Sample; keyword: string }
  }) {
    const { keyword, steps, approval } = automation
    this.profile = await createProfile(mode === 'test', keyword)
    const { db, tenant_id } = this.profile
    const { automationId } = await commit(db, {
      type: 'automation',
      tenant_id,
      draft_config: {
        name: 'Pricing',
        cover: 0,
        steps,
      },
    })
    const key = { tenant_id, id: automationId, revision: 1 }
    await commit(db, { ...key, type: 'approve', runs: [approval] })
    await commit(db, { ...key, type: 'toggle', enabled: true })
  }
  getTenantId() {
    return this.profile.tenant_id
  }
  getAccountId() {
    return this.profile.accountId
  }
  async getStepIndex() {
    return (await this.getConversations())[0]?.step_index
  }
  async receiveComment() {
    const { db, comment } = this.profile
    const [run] = await receiveEvent(db, comment)
    return run
  }
  async claimDelivery({ id, step }: { id: string; step: number }) {
    const { db, tenant_id } = this.profile
    await claimAction(db, { tenant_id, conversation_id: id, step_index: step })
  }
  async ageAttempt() {
    const { db, tenant_id } = this.profile
    await setAttempt(db, tenant_id, new Date(0))
  }
  async enqueueComment({
    copies = 1,
    delay = 0,
    newContact = false,
    tenantId,
    accountId,
  }: {
    copies?: number
    delay?: number
    newContact?: boolean
    tenantId: string
    accountId: string
  }) {
    const { db, comment } = this.profile
    let event = { ...comment, accountId }
    if (newContact) event = { ...event, eventId: random.eventId(), contactId: random.contactId() }
    for (let i = 0; i < copies; i++) await publish(db, 'inbox', { tenant_id: tenantId, event }, delay)
  }
  async enqueueDm({
    tenantId,
    accountId,
    eventId = random.eventId(),
    occurredAt = Date.now(),
    text,
  }: {
    tenantId: string
    accountId: string
    eventId?: EventId
    occurredAt?: number
    text: string
  }) {
    const { db, comment } = this.profile
    await publish(db, 'inbox', {
      tenant_id: tenantId,
      event: { type: 'dm.received', contactId: comment.contactId, accountId, eventId, text, occurredAt },
    })
  }
  setupDrain() {
    vi.spyOn(this.profile.db, 'destroy').mockResolvedValue()
    vi.mocked(connect).mockReturnValue(this.profile.db)
  }
  async createTenant({ test }: { test: boolean }) {
    return (await commit(this.profile.db, { type: 'tenant', name: 'Live', handle: random.username(), test })).tenant_id
  }
  async updateTenant({ test }: { test: boolean }) {
    await commit(this.profile.db, {
      type: 'tenant',
      tenant_id: this.getTenantId(),
      name: 'Smoke',
      handle: random.username(),
      test,
    })
  }
  async getTestFlag({ tenantId }: { tenantId: string }) {
    return (await readConsole(this.profile.db)).tenants.find((t) => t.tenant_id === tenantId)?.test
  }
  private linkError?: Error
  async linkProfile({ accountId }: { accountId: string }) {
    this.linkError = await rejection(linkInstagramAccount(this.profile.db, this.getTenantId(), accountId))
  }
  getLinkError() {
    return this.linkError
  }
  private response!: Response
  async drain({ tenantId }: { tenantId: string }) {
    this.response = await worker.fetch(
      new Request(`https://internal/test-tenants/${tenantId}/drain`, { method: 'POST' }),
      { DATABASE_URL: 'test' },
    )
  }
  getDrainStatus() {
    return this.response.status
  }
  getDrainBody() {
    return this.response.clone().json()
  }
  async setupProfile({ tenantId }: { tenantId: string }) {
    await seedProfile(this.profile.db, tenantId, tenantId, false)
  }
  getInteractions({ tenantId }: { tenantId: string }) {
    return interactions(this.profile.db, tenantId)
  }
  setupReceipts({ reply, prompt }: { reply: string; prompt: string }) {
    this.request
      .mockResolvedValueOnce(Response.json({ id: reply }))
      .mockResolvedValueOnce(Response.json({ message_id: prompt, recipient_id: this.profile.comment.contactId }))
  }
  private visible = 0
  async releaseOutbox() {
    this.visible = await makeVisible(this.profile.db, this.getTenantId(), 'outbox')
  }
  getVisibleJobs() {
    return this.visible
  }
  async processOutbox({ token, accountId }: { token: string; accountId: string }) {
    await processOutbox(this.profile.db, () => instagramGraph(accountId, token, this.request))
  }
  getAuthorization() {
    return this.request.mock.calls.map((args) => new Request(...args).headers.get('authorization'))
  }
  getPath() {
    return decodeURIComponent(new URL(new Request(...this.request.mock.calls.at(-1)!).url).pathname)
  }
  async runJobs({
    settings = {},
    scheduled = false,
  }: {
    settings?: Parameters<typeof runJobs>[1]
    scheduled?: boolean
  } = {}) {
    await runJobs(this.profile.db, settings, scheduled, this.request)
  }
  async setupBacklog({ messages }: { messages: number }) {
    const { db, tenant_id, comment } = this.profile
    for (let i = 0; i < messages; i++)
      await publish(db, 'inbox', { tenant_id, event: { ...comment, eventId: random.eventId() } })
  }
  async processBatch() {
    const { db, tenant_id } = this.profile
    await runJobs(db, {}, false)
    this.batches.push({ events: await interactions(db, tenant_id), pending: await pendingJobs(db, tenant_id) })
  }
  getBatchInteractions({ batch }: { batch: number }) {
    return this.batches[batch - 1].events
  }
  getJobsAfterBatch({ batch }: { batch: number }) {
    return this.batches[batch - 1].pending
  }
  getDistinctEvents({ batch }: { batch: number }) {
    return new Set(this.getBatchInteractions({ batch }).map((row) => row.event_id)).size
  }
  getMetaCalls() {
    return this.request.mock.calls.length
  }
  async getAcceptedActions() {
    return (await this.getActions()).filter((action) => action.status === 'accepted')
  }
  getActions() {
    return actions(this.profile.db, this.profile.tenant_id)
  }
  getConversations() {
    return conversations(this.profile.db, this.profile.tenant_id)
  }
  getPendingJobs({ tenantId }: { tenantId: string }) {
    return pendingJobs(this.profile.db, tenantId)
  }
}
async function createProfile(test: boolean, text: string) {
  const db = await openConsole()
  onTestFinished(db.destroy.bind(db))
  const tenant_id = random.id()
  const accountId = `test:${tenant_id}`
  await seedProfile(db, tenant_id, accountId, test)
  const comment = {
    accountId,
    contactId: random.contactId(),
    type: 'comment.received' as const,
    mediaId: random.id(),
    eventId: random.eventId(),
    text,
    occurredAt: Date.now(),
  }
  return { db, tenant_id, accountId, comment }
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
