import type { Sample, Step } from '@bloatato/contracts'

import { type Email, type EventId, random } from '@bloatato/testing/random'
import { afterAll, vi } from 'vitest'
import { commit } from '../src/database.ts'
import { actions, conversations, expireConversations, makeVisible, seedProfile } from '../src/fixtures.ts'
import { openConsole } from '../src/local.ts'
import { ack, read } from '../src/queue.ts'
import { claimAction, expireWaits, finishAction, receiveEvent } from '../src/runtime.ts'

const db = await openConsole()
afterAll(() => db.destroy())

type Shop = Awaited<ReturnType<typeof createShop>>
type Conversation = { id: string; shop: Shop }
type Subject = { conversation: Conversation }
type Claim = Awaited<ReturnType<Shop['claim']>>
type Options = { steps: Step[]; approval: Sample; maxConversationsPerPerson?: number }

export class TestEnv {
  private key!: Awaited<ReturnType<Shop['activate']>>
  private result: Awaited<ReturnType<typeof receiveEvent>> = []
  private queuedPrompt?: { conversation_id: string; step_index: number } | null
  private visible = 0
  private beforeDeadline?: string

  async setupAutomation({ steps, approval, maxConversationsPerPerson }: Options) {
    const shop = await createShop()
    this.key = await shop.activate(steps, approval, maxConversationsPerPerson)
    return shop
  }
  getStepIndex({ automation }: { automation: Shop }) {
    return conversations(db, automation.tenant_id).then((rows) => rows[0]?.step_index)
  }
  async claimDmDelivery({ conversation }: Subject) {
    return conversation.shop.claim(await this.getConversation({ conversation }))
  }
  async confirmDmDelivery({ claim }: { claim: Claim }) {
    await finishAction(db, claim, { resultId: random.id() })
  }
  async rejectDmDelivery({ claim }: { claim: Claim }) {
    await finishAction(db, claim, { error: 'permanent' })
  }
  async receiveEmailDm({
    conversation,
    eventId = random.eventId(),
    text = random.email(),
  }: Subject & { eventId?: EventId; text?: Email }) {
    this.result = await receiveEvent(db, conversation.shop.emailDm(eventId, text))
  }
  async receiveEarlyEmailDm({ conversation, eventId }: Subject & { eventId: EventId }) {
    const { tenant_id, emailDm } = conversation.shop
    this.result = await receiveEvent(db, emailDm(eventId), { tenant_id, active_conversation_id: conversation.id })
    this.visible = await makeVisible(db, tenant_id, 'inbox')
  }
  async processDeferredDm({ conversation }: Subject) {
    const queued = await read(db, 'inbox', conversation.shop.tenant_id)
    this.queuedPrompt = queued.message.prompt
    this.result = await receiveEvent(db, queued.message.event, queued.message)
    await ack(db, 'inbox', queued.id)
  }
  async receiveEmailDmAtDeadline({ conversation, deadline }: Subject & { deadline: Date }) {
    // PGlite reads statement_timestamp() from Date.now().
    const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline.getTime() - 1)
    try {
      await expireWaits(db, conversation.shop.tenant_id)
      this.beforeDeadline = (await this.getConversation({ conversation })).status
      clock.mockReturnValue(deadline.getTime())
      await this.receiveEmailDm({ conversation })
    } finally {
      clock.mockRestore()
    }
  }
  async expireConversation({ conversation }: Subject) {
    await expireConversations(db, conversation.shop.tenant_id)
    await expireWaits(db, conversation.shop.tenant_id)
  }
  async receiveComment({
    automation,
    text,
    eventId = random.eventId(),
  }: {
    automation: Shop
    text: string
    eventId?: EventId
  }) {
    this.result = await automation.sendComment(eventId, text)
  }
  async replaceAutomation({ conversation, steps, approval, maxConversationsPerPerson }: Subject & Options) {
    this.key = await conversation.shop.activate(steps, approval, maxConversationsPerPerson, this.key)
  }
  getStartedConversation({ automation }: { automation: Shop }) {
    const [started] = this.result
    if (!started) throw new Error('Comment did not start a conversation')
    return { id: started.id, shop: automation }
  }
  getConversation({ conversation }: Subject) {
    return db
      .selectFrom('conversations')
      .selectAll()
      .where('tenant_id', '=', conversation.shop.tenant_id)
      .where('id', '=', conversation.id)
      .executeTakeFirstOrThrow()
  }
  getConversations({ conversation }: Subject) {
    return conversations(db, conversation.shop.tenant_id)
  }
  async getDmDeliveries({ conversation }: Subject) {
    return (await actions(db, conversation.shop.tenant_id)).filter((row) => row.conversation_id === conversation.id)
  }
  async getLatestDmDelivery({ conversation }: Subject) {
    return (await this.getDmDeliveries({ conversation })).at(-1)
  }
  getResult() {
    return this.result
  }
  getVisibleCount() {
    return this.visible
  }
  getQueuedPrompt() {
    return this.queuedPrompt
  }
  getStatusBeforeDeadline() {
    return this.beforeDeadline
  }
  async getDmOutcome({ conversation, eventId }: Subject & { eventId: EventId }) {
    const row = await db
      .selectFrom('interactions')
      .select('outcome')
      .where('tenant_id', '=', conversation.shop.tenant_id)
      .where('event_id', '=', eventId)
      .executeTakeFirstOrThrow()
    return row.outcome
  }
  getClaimedDm({ claim }: { claim: Claim }) {
    return claim.step
  }
  async getReplyWindow({ conversation }: Subject) {
    const row = await this.getConversation({ conversation })
    return row.expires_at!.getTime() - row.updated_at.getTime()
  }
}

async function createShop() {
  const tenant_id = random.id()
  await seedProfile(db, tenant_id, tenant_id, false)
  const contact = { accountId: tenant_id, contactId: random.contactId() }
  const opening = {
    ...contact,
    type: 'comment.received' as const,
    mediaId: random.id(),

    occurredAt: Date.now(),
  }
  function sendComment(eventId: EventId, text: string) {
    return receiveEvent(db, { ...opening, eventId, text })
  }
  function emailDm(eventId: EventId, text = random.email()) {
    return { ...contact, type: 'dm.received' as const, eventId, text, occurredAt: Date.now() }
  }
  async function activate(
    steps: Step[],
    approval: Sample,
    maxConversationsPerPerson: number | null = null,
    previous?: { id: string; revision: number },
  ) {
    const revision = (previous?.revision ?? 0) + 1
    const draft_config = { name: 'Pricing', cover: 0, steps, maxConversationsPerPerson, replyDays: revision }
    const saved = await commit(db, { type: 'automation', tenant_id, ...previous, draft_config })
    const key = { tenant_id, id: saved.automationId!, revision }
    await commit(db, { type: 'approve', ...key, runs: [approval] })
    await commit(db, { type: 'toggle', ...key, enabled: true })
    return key
  }
  async function claim(run: { id: string; step_index: number }) {
    const action = await claimAction(db, { tenant_id, conversation_id: run.id, step_index: run.step_index })
    if (!action) throw new Error('Missing pending action')
    return action
  }
  return { tenant_id, activate, sendComment, emailDm, claim }
}
