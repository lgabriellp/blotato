import { createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Sample, Step } from '@bloatato/contracts'
import type { Settings } from '@bloatato/contracts/settings'
import { commit } from '@bloatato/database'
import {
  ageHistoryCheck,
  conversations,
  deadLetters,
  expireConversations,
  interactions,
  makeVisible,
  outboxDelays,
  setAttempt,
  actions as tenantActions,
} from '@bloatato/database/fixtures'
import { createGraphDatabase } from '@bloatato/database/graph-fixture'
import { openConsole } from '@bloatato/database/local'
import { enqueueEvents, pendingJobs, publish, read } from '@bloatato/database/queue'
import {
  atomic,
  claimAction,
  deliveryCandidates,
  finishAction,
  linkInstagramAccount,
  receiveEvent,
  recordDeliveryHistory,
} from '@bloatato/database/runtime'
import { type InstagramEvent, instagramGraph } from '@bloatato/instagram'
import { createFakeGraph } from '@bloatato/instagram/testing'
import { type ContactId, type EventId, random } from '@bloatato/testing/random'
import { processInbox, processOutbox, reconcileDeliveries, runJobs } from '@bloatato/worker/jobs'
import { afterAll, vi } from 'vitest'
import { api, type WithDatabase } from '../src/http.ts'

const db = await openConsole()
const withDatabase: WithDatabase = (run) => run(db)
const instagram = await createGraphDatabase()
afterAll(() => db.destroy())
afterAll(() => instagram.destroy())
const url = 'https://example.org/api/instagram'
const secrets = { INSTAGRAM_APP_SECRET: 'test-secret', INSTAGRAM_VERIFY_TOKEN: 'challenge-token' }

type Interaction = { comment: EventId } | 'deliver' | { dm: string }
type Shop = Awaited<ReturnType<typeof createShop>>

export class TestEnv {
  private shop!: Shop

  private lastEvents: Awaited<ReturnType<typeof receiveEvent>> = []
  private lastJobs: boolean[] = []
  private lastRecovery: Awaited<ReturnType<Shop['recover']>> = []
  private history!: ReturnType<typeof vi.fn<typeof fetch>>
  private notifications: number[] = []
  private consumed: boolean[] = []
  private wake = vi.fn()
  private send = vi.fn<typeof fetch>()
  getKeyword() {
    return this.shop.keyword
  }
  getContactId() {
    return this.shop.contactId
  }
  getStepIndex() {
    return this.getConversations().then((rows) => rows[0]?.step_index)
  }
  getCurrentConversation() {
    return this.shop.run()
  }
  getReceivedConversations() {
    return this.lastEvents
  }
  getJobs() {
    return this.lastJobs
  }
  getProcessed() {
    return this.lastJobs[0]
  }
  getSendCount() {
    return this.send.mock.calls.length
  }
  getRecovery() {
    return this.lastRecovery
  }
  getHistoryMethods() {
    return new Set(this.history.mock.calls.map(([, init]) => init?.method))
  }
  getNotificationStatuses() {
    return this.notifications
  }
  getConsumedNotifications() {
    return this.consumed
  }
  getNotifications() {
    return this.wake.mock.calls.length
  }
  async getMessages() {
    return (await this.getDeliveries()).map((d) => d.body)
  }
  async getDelivery({ step }: { step: number }) {
    return (await this.getActions()).find((row) => row.step_index === step)!
  }
  async getActionsAtStep({ step }: { step: number }) {
    return (await this.getActions()).filter((row) => row.step_index === step)
  }
  async getReceiptOwners({ id }: { id: string | null }) {
    return (await this.getActions()).filter((row) => row.result_id === id)
  }
  async getNextDelay() {
    return (await this.getDelays())[0].delay
  }
  getDelays() {
    return outboxDelays(db, this.shop.tenant_id)
  }
  async enqueueComment({ eventId, mediaId }: { eventId: EventId; mediaId?: string }) {
    await enqueueEvents(db, [
      { ...this.shop.comment, type: 'comment.received', eventId, mediaId: mediaId ?? random.id() },
    ])
  }
  async enqueueDms({ messages }: { messages: { eventId: EventId; text: string; occurredAt?: number }[] }) {
    await enqueueEvents(
      db,
      messages.map((message) => ({ ...emailDm(this.shop, message.eventId), ...message })),
    )
  }
  async expireConversations() {
    await expireConversations(db, this.shop.tenant_id)
  }
  async setupAdditionalAutomation({ steps, approval }: { steps: Step[]; approval: Sample }) {
    const tenant_id = this.shop.tenant_id
    const { automationId } = await commit(db, {
      type: 'automation',
      tenant_id,
      draft_config: { name: random.text(), cover: 0, steps },
    })
    const key = { tenant_id, id: automationId, revision: 1 }
    await commit(db, { ...key, type: 'approve', runs: [approval] })
    await commit(db, { ...key, type: 'toggle', enabled: true })
  }
  async claimDelivery({ step, conversationId }: { step: number; conversationId?: string }) {
    return (await claimAction(db, {
      tenant_id: this.shop.tenant_id,
      conversation_id: conversationId ?? (await this.shop.run()).id,
      step_index: step,
    }))!
  }
  async confirmDelivery({
    claim,
    resultId,
  }: {
    claim: NonNullable<Awaited<ReturnType<typeof claimAction>>>
    resultId: string
  }) {
    await finishAction(db, claim, { resultId })
  }
  async releaseInbox() {
    await visible(this.shop.tenant_id, 'inbox')
  }
  async readOutbox() {
    this.outbox = await read(db, 'outbox', this.shop.tenant_id)
  }
  private outbox: unknown
  getOutbox() {
    return this.outbox
  }
  async setRetryTime({ step, at }: { step: number; at: Date }) {
    await setAttempt(db, this.shop.tenant_id, this.shop.sentAt, step, at)
  }
  async receiveComment({ eventId = random.eventId(), contactId }: { eventId?: EventId; contactId?: ContactId } = {}) {
    this.lastEvents = await receiveEvent(db, {
      ...this.shop.comment,
      eventId,
      contactId: contactId ?? this.shop.contactId,
    })
    return this.lastEvents[0]
  }
  async notify({
    channel,
    eventId = random.eventId(),
    text,
  }: {
    channel: 'comment' | 'dm'
    eventId?: EventId
    text: string
  }) {
    const { accountId, contactId } = this.shop
    const response = await requestApi(
      post(delivery(channel, accountId, eventId, text, contactId)),
      secrets,
      withDatabase,
      this.wake,
    )
    this.notifications.push(response.status)
    this.consumed.push(await this.shop.incoming())
  }
  async receiveDm({
    eventId = random.eventId(),
    text,
    replyTo,
  }: {
    eventId?: EventId
    text: string
    replyTo?: string
  }) {
    await publish(db, 'inbox', {
      tenant_id: this.shop.tenant_id,
      event: { ...emailDm(this.shop, eventId), type: 'dm.received', text, replyTo, occurredAt: Date.now() },
    })
    this.lastJobs = [await this.shop.incoming()]
  }
  async processOutbox({
    workers = 1,
    request = this.shop.graph.request,
  }: {
    workers?: number
    request?: typeof fetch
  } = {}) {
    this.send.mockImplementation(request)
    this.lastJobs = await Promise.all(Array.from({ length: workers }, () => this.shop.outgoing(this.send)))
  }
  async acceptDelivery({ args }: { args: Parameters<typeof fetch> }) {
    return this.shop.graph.request(...args)
  }
  getDmText({ delivery }: { delivery: { body: Record<string, unknown> } }) {
    const message = delivery.body.message
    if (!message || typeof message !== 'object' || !('text' in message) || typeof message.text !== 'string')
      throw new Error('Missing DM text')
    return message.text
  }
  async sendExtraDm({ text }: { text: string }) {
    const { accountId, graph, contactId } = this.shop
    await instagramGraph(accountId, 'test-token', graph.request).sendMessage(contactId, text)
  }
  async disable() {
    await commit(db, { ...this.shop.key, type: 'toggle', enabled: false })
  }
  async releaseOutbox() {
    await visible(this.shop.tenant_id, 'outbox')
  }
  async ageAttempt({ step, attempts = 1 }: { step: number; attempts?: number }) {
    const { attemptedAt, retriedAt } = attemptTimes(this.shop.sentAt, attempts)
    await setAttempt(db, this.shop.tenant_id, attemptedAt, step, retriedAt)
  }
  setupHistory({ responses = [] }: { responses?: Response[] } = {}) {
    this.history = vi.fn(this.shop.graph.request)
    for (const response of responses) this.history.mockResolvedValueOnce(response)
  }
  async allowHistoryCheck({ step }: { step: number }) {
    await ageHistoryCheck(db, this.shop.tenant_id, step)
  }
  async reconcile({ workers = 1 }: { workers?: number } = {}) {
    this.lastRecovery = (
      await Promise.all(Array.from({ length: workers }, () => this.shop.recover(this.history)))
    ).flat()
  }
  async enqueueDelivery({ step, attempts = 0 }: { step: number; attempts?: number }) {
    await publish(db, 'outbox', {
      tenant_id: this.shop.tenant_id,
      conversation_id: (await this.shop.run()).id,
      step_index: step,
      attempts,
    })
  }
  async enqueueComments({ count }: { count: number }) {
    const { tenant_id, comment } = this.shop
    await Promise.all(Array.from({ length: count }, () => publish(db, 'inbox', { tenant_id, event: comment })))
  }
  async processInbox({ workers = 1 }: { workers?: number } = {}) {
    this.lastJobs = await Promise.all(Array.from({ length: workers }, () => this.shop.incoming()))
  }

  getPendingJobs() {
    return pendingJobs(db, this.shop.tenant_id)
  }
  getActions() {
    return this.shop.actions()
  }
  getInteractions() {
    return interactions(db, this.shop.tenant_id)
  }
  getDeliveries() {
    return this.shop.graph.deliveries()
  }
  getConversations() {
    return conversations(db, this.shop.tenant_id)
  }
  async getFinalStatus() {
    return (await this.shop.run()).status
  }
  getDeadLetters() {
    return deadLetters(db, this.shop.tenant_id)
  }
  async setupAutomation(options: ShopOptions) {
    this.shop = await createShop(db, options)
    return this.shop
  }
  selectAccount({ account }: { account: Shop }) {
    this.shop = account
  }
  private indexes: (number | undefined)[] = []
  async performInteractions({ interactions }: { interactions: readonly Interaction[] }) {
    this.indexes = []
    for (const action of interactions) {
      if (action === 'deliver') await this.processOutbox()
      if (typeof action === 'object' && 'comment' in action) await this.receiveComment({ eventId: action.comment })
      if (typeof action === 'object' && 'dm' in action) await this.receiveDm({ text: action.dm })
      this.indexes.push(await this.getStepIndex())
    }
  }
  getStepIndexes() {
    return this.indexes
  }

  private response!: Response
  private database = vi.fn(() => db)
  async requestWebhook({ request, settings = secrets }: { request: Request; settings?: Settings }) {
    this.response = await requestApi(request, settings, (run) => run(this.database()), this.wake)
  }
  async checkHealth({ offline = false }: { offline?: boolean } = {}) {
    this.response = await requestApi(
      new Request(new URL('/api/health', url)),
      {},
      (run) => {
        if (offline) throw new Error('offline')
        return run(db)
      },
      this.wake,
    )
  }
  getWebhookAccountId() {
    return this.shop.accountId
  }
  getWakeCount() {
    return this.wake.mock.calls.length
  }
  getStatus() {
    return this.response.status
  }
  getResponseText() {
    return this.response.clone().text()
  }
  getDatabaseCalls() {
    return this.database.mock.calls.length
  }
  async getInteractionIds() {
    return (await this.getInteractions()).map((row) => row.event_id).sort()
  }
  async postComment({ eventId, text }: { eventId: EventId; text: string }) {
    const { accountId, contactId } = this.shop
    const response = await requestApi(
      post(delivery('comment', accountId, eventId, text, contactId)),
      secrets,
      withDatabase,
      this.wake,
    )
    this.notifications.push(response.status)
  }
  private interruptTransitionResult!: Awaited<ReturnType<typeof interruptTransition>>
  async interruptTransition() {
    this.interruptTransitionResult = await interruptTransition(this.shop)
  }
  getInterruption = () => this.interruptTransitionResult.interruption
  getStagedJob = () => this.interruptTransitionResult.stagedJob
  private restartWorkerResult!: Awaited<ReturnType<typeof restartWorker>>
  async restartWorker({ eventId, automation }: { eventId: EventId; automation: Definition }) {
    this.restartWorkerResult = await restartWorker(eventId, automation)
  }
  getAccountId = () => this.restartWorkerResult.accountId
  getWebhookStatus = () => this.restartWorkerResult.webhookStatus
  getRestartError = () => this.restartWorkerResult.interruption
  getPublished = () => this.restartWorkerResult.published
  getStranded = () => this.restartWorkerResult.stranded
  getCallsBeforeRecovery = () => this.restartWorkerResult.callsBeforeRecovery
  getRecoveryCalls = () => this.restartWorkerResult.recoveryCalls
  getRestartedDeliveries = () => this.restartWorkerResult.deliveries
  getRestartedActions = () => this.restartWorkerResult.actions
  getRestartedConversations = () => this.restartWorkerResult.conversations

  private candidates: Awaited<ReturnType<typeof deliveryCandidates>> = []
  private outcomes: Awaited<ReturnType<typeof recordDeliveryHistory>>[] = []
  async reconcileWithReceipt({ resultId }: { resultId: string }) {
    const { accountId, tenant_id, sentAt } = this.shop
    await setAttempt(db, tenant_id, sentAt)
    this.candidates = await deliveryCandidates(db, accountId)
    this.outcomes = (
      await Promise.all(
        this.candidates.map((candidate) =>
          recordDeliveryHistory(db, accountId, candidate, { status: 'matched', resultId }),
        ),
      )
    ).sort()
  }
  getCandidates() {
    return this.candidates
  }
  getOutcomes() {
    return this.outcomes
  }

  private restartAfterAcceptanceResult!: Awaited<ReturnType<typeof restartAfterAcceptance>>
  async restartAfterAcceptance(options: Parameters<typeof restartAfterAcceptance>[0]) {
    this.restartAfterAcceptanceResult = await restartAfterAcceptance(options)
  }
  getLostReceiptError = () => this.restartAfterAcceptanceResult.interruption
  getBeforeRestart = () => this.restartAfterAcceptanceResult.initialDeliveries
  getUnconfirmedAction = () => this.restartAfterAcceptanceResult.stranded
  getRequestCount = () => this.restartAfterAcceptanceResult.requestCount
  getMethods = () => this.restartAfterAcceptanceResult.methods
  getRestoredDeliveries = () => this.restartAfterAcceptanceResult.deliveries
  getRestoredAction = () => this.restartAfterAcceptanceResult.recoveredAction
  getRestoredConversations = () => this.restartAfterAcceptanceResult.conversations
  getRestoredJobs = () => this.restartAfterAcceptanceResult.pendingJobs
}

type Definition = { steps: Step[]; keyword: string; approval: Sample }
type ShopOptions = {
  automation: Definition
  maxConversationsPerPerson?: number | null
  contactId?: ContactId
  commentId?: EventId
}
async function createShop(
  db: Awaited<ReturnType<typeof openConsole>>,
  {
    automation,
    maxConversationsPerPerson = null,
    contactId = random.contactId(),
    commentId = random.eventId(),
  }: ShopOptions,
) {
  const { keyword, steps, approval } = automation
  const { tenant_id } = await commit(db, {
    type: 'tenant',
    name: 'North',
    handle: random.username(),
  })
  const accountId = `ig_${tenant_id}`
  await linkInstagramAccount(db, tenant_id, accountId)
  const { automationId } = await commit(db, {
    type: 'automation',
    tenant_id,
    draft_config: { name: 'Guide', cover: 0, steps, maxConversationsPerPerson },
  })
  const key = { tenant_id, id: automationId, revision: 1 }
  await commit(db, { ...key, type: 'approve', runs: [approval] })
  await commit(db, { ...key, type: 'toggle', enabled: true })
  const comment: InstagramEvent = {
    accountId,
    eventId: commentId,
    mediaId: random.id(),
    occurredAt: Date.now(),
    type: 'comment.received',
    contactId,
    text: keyword,
  }
  const incoming = () => processInbox(db, tenant_id)
  const sendDm = async (text: string) => {
    await publish(db, 'inbox', {
      tenant_id,
      event: {
        type: 'dm.received',
        accountId,
        contactId,
        eventId: random.eventId(),
        occurredAt: Date.now(),
        text,
      },
    })
    if (!(await incoming())) throw new Error('Missing queued reply')
  }
  const sentAt = new Date(Date.now() - 120_000)
  const graph = createFakeGraph(instagram, tenant_id, comment.contactId, { accountId, sentAt })
  const client = (request: typeof fetch) => instagramGraph(accountId, 'test-token', request)
  const outgoing = (request: typeof fetch = graph.request) => processOutbox(db, () => client(request), tenant_id)
  const recover = (request: typeof fetch = graph.request) => reconcileDeliveries(db, client(request))
  const actions = () => tenantActions(db, tenant_id)
  const run = async () => {
    const [conversation] = await conversations(db, tenant_id)
    if (!conversation) throw new Error('Missing conversation')
    return conversation
  }
  return {
    keyword,
    automation,
    contactId,
    commentId,
    tenant_id,
    accountId,
    comment,
    key,
    incoming,
    outgoing,
    run,
    actions,
    graph,
    sentAt,
    recover,
    sendDm,
  }
}
function requestApi(request: Request, settings: Settings, withDatabase: WithDatabase, wake: () => void) {
  return api.fetch(request, {
    settings,
    withDatabase,
    withConsole: withDatabase,
    consoleAllowed: false,
    drain: vi.fn(),
    wake,
  })
}

function post(payload: unknown, secret = secrets.INSTAGRAM_APP_SECRET) {
  const body = JSON.stringify(payload)
  const mac = createHmac('sha256', secret).update(body).digest('hex')
  return new Request(url, { method: 'POST', body, headers: { 'X-Hub-Signature-256': `sha256=${mac}` } })
}
function delivery(
  channel: 'comment' | 'dm',
  account: string,
  id: string,
  text: string,
  contactId = random.contactId(),
) {
  if (channel === 'dm') {
    const messaging = [
      { sender: { id: contactId }, recipient: { id: account }, timestamp: Date.now(), message: { mid: id, text } },
    ]
    return { object: 'instagram', entry: [{ id: account, messaging }] }
  }
  const changes = [{ field: 'comments', value: { id, from: { id: contactId }, media: { id: random.id() }, text } }]
  return { object: 'instagram', entry: [{ id: account, changes }] }
}
async function visible(tenant_id: string, queue: 'inbox' | 'outbox', database = db) {
  if ((await makeVisible(database, tenant_id, queue)) !== 1)
    throw new Error(`Expected exactly one delayed job in ${queue}`)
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

async function interruptTransition(shop: Shop) {
  const stagedJob: unknown[] = []

  const interruption = await rejection(
    atomic(db, async (trx) => {
      const row = await read(db, 'inbox', shop.tenant_id, trx)
      await receiveEvent(db, row.message.event, undefined, trx)
      stagedJob.push(await read(db, 'outbox', shop.tenant_id, trx))
      throw new Error('interrupted')
    }),
  )
  return { interruption, stagedJob }
}

async function restartWorker(eventId: EventId, automation: Definition) {
  const directory = await mkdtemp(join(tmpdir(), 'bloatato-restart-'))
  let disk = await openConsole(directory)
  try {
    const { tenant_id, accountId, graph, sentAt, keyword, contactId } = await createShop(disk, { automation })
    const env = { ...secrets, INSTAGRAM_TOKENS: JSON.stringify({ [accountId]: 'test-token' }) }
    const receive = () =>
      requestApi(
        post(delivery('comment', accountId, eventId, keyword, contactId)),
        env,
        (run) => run(disk),
        () => {},
      )
    const webhookStatus = (await receive()).status
    await disk.destroy()
    disk = await openConsole(directory)
    // Lose the worker's database connection after publication but before receipt + ack.
    const interrupt: typeof fetch = async (...args) => {
      const receipt = await graph.request(...args)
      await disk.destroy()
      return receipt
    }
    const interruption = await rejection(runJobs(disk, env, false, interrupt))
    disk = await openConsole(directory)
    const [published] = await graph.deliveries()

    const stranded = await setAttempt(disk, tenant_id, sentAt)

    await visible(tenant_id, 'outbox', disk)
    const calls: string[] = []
    const request: typeof fetch = async (input, init) => {
      const req = new Request(input, init)
      calls.push(`${req.method} ${new URL(req.url).pathname}`)
      return graph.request(req)
    }
    await runJobs(disk, env, false, request)
    const callsBeforeRecovery = [...calls]
    await runJobs(disk, env, true, request)
    await receive()
    await runJobs(disk, env, true, request)

    const delivered = await graph.deliveries()

    const actions = await tenantActions(disk, tenant_id)
    const observedConversations = await conversations(disk, tenant_id)

    return {
      accountId,
      webhookStatus,
      interruption,
      published,
      stranded,
      callsBeforeRecovery,
      recoveryCalls: calls,
      deliveries: delivered,
      actions,
      conversations: observedConversations,
    }
  } finally {
    await disk.destroy()
    await rm(directory, { recursive: true, force: true })
  }
}

async function restartAfterAcceptance({
  step,
  automation,
  interactions,
}: {
  step: number
  automation: Definition
  interactions: readonly Interaction[]
}) {
  const methods = []

  const directory = await mkdtemp(join(tmpdir(), 'bloatato-dm-restart-'))
  let disk = await openConsole(directory)
  try {
    const shop = await createShop(disk, { automation })
    const { tenant_id, accountId, graph, sentAt } = shop
    for (const action of interactions) {
      if (action === 'deliver') await shop.outgoing()
      if (typeof action === 'object' && 'comment' in action)
        await receiveEvent(disk, { ...shop.comment, eventId: action.comment })
      if (typeof action === 'object' && 'dm' in action) await shop.sendDm(action.dm)
    }
    const interruption = await rejection(
      shop.outgoing(async (...args) => {
        const accepted = await graph.request(...args)
        await disk.destroy()
        return accepted
      }),
    )
    const delivered = await graph.deliveries()

    disk = await openConsole(directory)
    const stranded = await setAttempt(disk, tenant_id, sentAt, step)
    await visible(tenant_id, 'outbox', disk)
    const requests = vi.fn(graph.request)
    const env = { INSTAGRAM_TOKENS: JSON.stringify({ [accountId]: 'test-token' }) }
    await runJobs(disk, env, true, requests)
    await runJobs(disk, env, true, requests)
    const requestCount = requests.mock.calls.length
    for (const args of requests.mock.calls) methods.push(new Request(...args).method)
    const observedDeliveries = await graph.deliveries()
    const recoveredAction = (await tenantActions(disk, tenant_id)).at(-1)
    const observedConversations = await conversations(disk, tenant_id)
    const observedPendingJobs = await pendingJobs(disk, tenant_id)

    return {
      interruption,
      initialDeliveries: delivered,
      stranded,
      requestCount,
      methods,
      deliveries: observedDeliveries,
      recoveredAction,
      conversations: observedConversations,
      pendingJobs: observedPendingJobs,
    }
  } finally {
    await disk.destroy()
    await rm(directory, { recursive: true, force: true })
  }
}

function attemptTimes(sentAt: Date, attempts: number) {
  // Keep any rejected attempt outside the delivery window.
  if (attempts === 2) return { attemptedAt: new Date(sentAt.getTime() - 120_000), retriedAt: sentAt }
  return { attemptedAt: sentAt }
}

function emailDm(shop: Shop, eventId: string): InstagramEvent {
  return {
    accountId: shop.accountId,
    contactId: shop.comment.contactId,
    eventId,
    type: 'dm.received',
    text: random.email(),
    occurredAt: Date.now(),
  }
}

export { delivery, post, secrets, url }
