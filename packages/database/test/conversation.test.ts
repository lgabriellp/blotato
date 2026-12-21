import type { Step } from '@bloatato/contracts'
import { dm, link, trigger, wait } from '@bloatato/testing/pricing'
import { afterAll, expect, test, vi } from 'vitest'
import { commit } from '../src/database.ts'
import { actions, conversations, expireConversations, makeVisible, seedProfile } from '../src/fixtures.ts'
import { openConsole } from '../src/local.ts'
import { ack, read } from '../src/queue.ts'
import { claimAction, expireWaits, finishAction, receiveEvent } from '../src/runtime.ts'

const db = await openConsole()
afterAll(() => db.destroy())

const questions = [
  trigger,
  dm,
  wait,
  { ...dm, text: 'Confirm email' },
  wait,
  { ...dm, text: 'Billing email?' },
  wait,
  link,
]

type Shop = Awaited<ReturnType<typeof createShop>>
type Conversation = Awaited<ReturnType<typeof receiveEvent>>[number]

test('ROB-04 an early reply deferred for the first prompt cannot answer the third', async () => {
  const env = new TestEnv()
  await env.setupAutomation({ steps: questions })

  await env.deferReply()
  await env.answer({ eventId: 'first' })
  await env.answer({ eventId: 'second' })
  await env.processDeferredReply()

  expect(env.getVisibleCount()).toBe(1)
  expect(env.getQueuedPrompt()).toEqual({ conversation_id: env.getOriginalId(), step_index: 1 })
  expect(env.getIgnoredResults()).toEqual([[]])
  expect(await env.getConversations()).toMatchObject([{ id: env.getOriginalId(), status: 'waiting', step_index: 6 }])
  expect(await env.getActions()).toHaveLength(3)
  expect(await env.getEarlyOutcome()).toBe('ignored')
})

test('ROB-11 three consecutive questions each consume one matching reply', async () => {
  const env = new TestEnv()
  await env.setupAutomation({ steps: questions })
  await env.setupWaiting()

  await env.answer({ eventId: '1', text: 'mia1@example.org' })
  await env.answer({ eventId: '2', text: 'mia2@example.org' })
  await env.answer({ eventId: '3', text: 'mia3@example.org' })

  expect(env.getReplies()).toMatchObject([
    { id: env.getOriginalId(), step_index: 3 },
    { id: env.getOriginalId(), step_index: 5 },
    { id: env.getOriginalId(), step_index: 7 },
  ])
  expect(env.getDeliveries()).toMatchObject([
    { step_index: 4, status: 'waiting' },
    { step_index: 6, status: 'waiting' },
    { step_index: 8 },
  ])
  expect(await env.getConversations()).toMatchObject([{ status: 'completed' }])
  expect(await env.getActionSteps()).toEqual([1, 3, 5, 7])
})

test('ROB-12 identical reply text with a fresh event ID answers the next question, a replay cannot', async () => {
  const env = new TestEnv()
  await env.setupAutomation({ steps: [trigger, dm, wait, dm, wait, link] })
  await env.setupWaiting()

  await env.answer({ eventId: 'first' })
  await env.replayAnswer({ eventId: 'first' })
  await env.answer({ eventId: 'second' })

  expect(env.getIgnoredResults()).toEqual([[]])
  expect(env.getStatus()).toBe('completed')
  expect(await env.getActions()).toHaveLength(3)
})

test('ROB-14 a reply at the exact expiration timestamp is too late', async () => {
  const env = new TestEnv()
  await env.setupAutomation({ steps: [trigger, dm, wait, link] })
  await env.setupWaiting()

  await env.answerAtDeadline()

  expect(env.getStatusBeforeDeadline()).toBe('waiting')
  expect(env.getIgnoredResults()).toEqual([[]])
  expect(await env.getConversations()).toMatchObject([{ status: 'expired', finished_at: env.getDeadline() }])
  expect(await env.getActions()).toHaveLength(1)
})

test('ROB-17 a permanently failed conversation consumes its slot and a higher limit permits a fresh start', async () => {
  const env = new TestEnv()
  await env.setupAutomation({ steps: [trigger, dm, wait, link], maxConversationsPerPerson: 1 })

  await env.rejectDelivery()
  await env.tryStart({ eventId: 'denied' })
  await env.replaceAutomation({ steps: [trigger, dm, wait, link], maxConversationsPerPerson: 2 })
  await env.tryStart({ eventId: 'denied' })
  await env.startAgain()

  expect(env.getStatus()).toBe('failed')
  expect(env.getIgnoredResults()).toEqual([[], []])
  expect(env.getFreshId()).not.toBe(env.getOriginalId())
  expect(env.getFreshRevision()).toBe(2)
  expect(await env.getConversations()).toContainEqual(env.getConversation())
})

test('ROB-18 a new comment after expiration can start a new conversation without reopening the old one', async () => {
  const env = new TestEnv()
  await env.setupAutomation({ steps: [trigger, dm, wait, link] })
  await env.setupWaiting()

  await env.expire()
  await env.startAgain()
  await env.tryStart({ eventId: 'open' })
  await env.deliverFreshPrompt()

  expect(env.getFreshId()).not.toBe(env.getOriginalId())
  expect(env.getIgnoredResults()).toEqual([[]])
  expect(env.getStatus()).toBe('waiting')
  expect(await env.getConversations()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: env.getOriginalId(), status: 'expired' }),
      expect.objectContaining({ id: env.getFreshId(), status: 'waiting' }),
    ]),
  )
})

test('ROB-19 two replacements preserve the original prompts, reply window and final response', async () => {
  const env = new TestEnv()
  await env.setupAutomation({ steps: [trigger, dm, wait, dm, wait, link] })
  await env.setupWaiting()

  await env.replaceAutomation({ steps: [trigger, dm, wait, link] })
  await env.replaceAutomation({ steps: [trigger, { ...dm, text: 'Latest' }] })
  await env.answer({ eventId: 'one' })
  await env.answer({ eventId: 'two' })
  await env.startAgain()
  await env.claimFreshPrompt()

  expect(env.getOriginalWait()).toEqual([env.getWaiting()])
  expect(env.getSteps()).toEqual([dm, link])
  expect(env.getDeliveries()).toMatchObject([
    { automation_revision: 1, reply_days: 1, step_index: 4 },
    { status: 'completed' },
  ])
  expect(env.getWindow()).toBe(86400000)
  expect(env.getFreshPrompt()).toBe('Latest')
})

class TestEnv {
  private shop!: Shop
  private key!: Awaited<ReturnType<Shop['activate']>>
  private opening!: Conversation
  private current!: Conversation
  private waiting!: Conversation
  getWaiting() {
    return this.waiting
  }
  private readonly replies: Conversation[] = []
  private readonly delivered: Conversation[] = []
  private readonly ignored: Conversation[][] = []
  private queuedPrompt?: { conversation_id: string; step_index: number } | null
  private visible = 0
  private beforeDeadline?: string
  private snapshot: Conversation[] = []
  private fresh!: Conversation
  private readonly steps: Step[] = []
  private currentPrompt?: string

  async setupAutomation({
    steps,
    maxConversationsPerPerson = null,
  }: {
    steps: Step[]
    maxConversationsPerPerson?: number | null
  }) {
    this.shop = await createShop()
    this.key = await this.shop.activate(steps, maxConversationsPerPerson)
    const [opening] = await this.shop.start('open')
    this.opening = opening
    this.current = opening
  }
  async setupWaiting() {
    this.current = await this.shop.deliver(this.opening)
    this.waiting = this.current
  }
  async deferReply() {
    const { tenant_id, claim, email } = this.shop
    const first = await claim(this.opening)
    await receiveEvent(db, email('early'), { tenant_id, active_conversation_id: this.opening.id })
    this.visible = await makeVisible(db, tenant_id, 'inbox')
    await finishAction(db, first, { resultId: 'question' })
  }
  async processDeferredReply() {
    const { tenant_id } = this.shop
    const queued = await read(db, 'inbox', tenant_id)
    this.queuedPrompt = queued.message.prompt
    this.ignored.push(await receiveEvent(db, queued.message.event, queued.message))
    await ack(db, 'inbox', queued.id)
  }
  async answer({ eventId, text }: { eventId: string; text?: string }) {
    const [next] = await receiveEvent(db, this.shop.email(eventId, text))
    this.replies.push(next)
    const action = await this.shop.claim(next)
    this.steps.push(action.step)
    this.current = (await finishAction(db, action, { resultId: crypto.randomUUID() }))!
    this.delivered.push(this.current)
  }
  async replayAnswer({ eventId }: { eventId: string }) {
    this.ignored.push(await receiveEvent(db, this.shop.email(eventId)))
  }
  async answerAtDeadline() {
    // PGlite reads statement_timestamp() from Date.now().
    const deadline = this.current.expires_at!.getTime()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline - 1)
    try {
      await expireWaits(db, this.shop.tenant_id)
      this.beforeDeadline = (await this.getConversations())[0].status
      clock.mockReturnValue(deadline)
      this.ignored.push(await receiveEvent(db, this.shop.email('boundary')))
    } finally {
      clock.mockRestore()
    }
  }
  async rejectDelivery() {
    this.current = (await finishAction(db, await this.shop.claim(this.opening), { error: 'permanent' }))!
  }
  async tryStart({ eventId }: { eventId: string }) {
    this.ignored.push(await this.shop.start(eventId))
  }
  async replaceAutomation({
    steps,
    maxConversationsPerPerson = null,
  }: {
    steps: Step[]
    maxConversationsPerPerson?: number | null
  }) {
    this.key = await this.shop.activate(steps, maxConversationsPerPerson, this.key)
    this.snapshot = await this.getConversations()
  }
  async startAgain() {
    const [fresh] = await this.shop.start('fresh')
    this.fresh = fresh
  }
  async expire() {
    await expireConversations(db, this.shop.tenant_id)
  }
  async deliverFreshPrompt() {
    this.current = await this.shop.deliver(this.fresh)
  }
  async claimFreshPrompt() {
    this.currentPrompt = (await this.shop.claim(this.fresh)).step.text
  }
  getConversations() {
    return conversations(db, this.shop.tenant_id)
  }
  getActions() {
    return actions(db, this.shop.tenant_id)
  }
  async getActionSteps() {
    return (await this.getActions()).map((a) => a.step_index)
  }
  getOriginalId() {
    return this.opening.id
  }
  getVisibleCount() {
    return this.visible
  }
  getQueuedPrompt() {
    return this.queuedPrompt
  }
  getIgnoredResults() {
    return this.ignored
  }
  getReplies() {
    return this.replies
  }
  getDeliveries() {
    return this.delivered
  }
  getStatus() {
    return this.current.status
  }
  getConversation() {
    return this.current
  }
  getDeadline() {
    return this.current.expires_at
  }
  getStatusBeforeDeadline() {
    return this.beforeDeadline
  }
  getFreshId() {
    return this.fresh.id
  }
  getFreshRevision() {
    return this.fresh.automation_revision
  }
  getOriginalWait() {
    return this.snapshot
  }
  getSteps() {
    return this.steps
  }
  getWindow() {
    const [wait] = this.delivered
    return wait.expires_at!.getTime() - wait.updated_at.getTime()
  }
  getFreshPrompt() {
    return this.currentPrompt
  }
  async getEarlyOutcome() {
    const row = await db
      .selectFrom('interactions')
      .select('outcome')
      .where('tenant_id', '=', this.shop.tenant_id)
      .where('event_id', '=', 'early')
      .executeTakeFirstOrThrow()
    return row.outcome
  }
}

async function createShop() {
  const tenant_id = crypto.randomUUID()
  await seedProfile(db, tenant_id, tenant_id, false)
  const contact = { accountId: tenant_id, contactId: 'mia' }
  const opening = {
    ...contact,
    type: 'comment.received' as const,
    mediaId: 'post',
    text: 'pricing',
    occurredAt: Date.now(),
  }
  function start(eventId: string) {
    return receiveEvent(db, { ...opening, eventId })
  }
  function email(eventId: string, text = 'mia@example.org') {
    return { ...contact, type: 'dm.received' as const, eventId, text, occurredAt: Date.now() }
  }
  async function activate(
    steps: Step[],
    maxConversationsPerPerson: number | null = null,
    previous?: { id: string; revision: number },
  ) {
    const revision = (previous?.revision ?? 0) + 1
    const draft_config = { name: 'Pricing', cover: 0, steps, maxConversationsPerPerson, replyDays: revision }
    const saved = await commit(db, { type: 'automation', tenant_id, ...previous, draft_config })
    const key = { tenant_id, id: saved.automationId!, revision }
    const replies = steps
      .slice(1)
      .filter((s) => s.kind === 'trigger')
      .map(() => email('sample').text)
    await commit(db, { type: 'approve', ...key, runs: [{ input: 'pricing', replies }] })
    await commit(db, { type: 'toggle', ...key, enabled: true })
    return key
  }
  async function claim(run: { id: string; step_index: number }) {
    const action = await claimAction(db, { tenant_id, conversation_id: run.id, step_index: run.step_index })
    if (!action) throw new Error('Missing pending action')
    return action
  }
  async function deliver(run: Parameters<typeof claim>[0]) {
    const action = await claim(run)
    return (await finishAction(db, action, { resultId: crypto.randomUUID() }))!
  }
  return { tenant_id, activate, start, email, deliver, claim }
}
