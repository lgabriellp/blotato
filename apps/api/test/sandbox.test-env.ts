import { once } from 'node:events'
import type { Sample, SandboxMessage, Step } from '@blotato/contracts'
import { commit, readConsole } from '@blotato/database'
import {
  actions,
  conversations,
  expireConversations,
  interactions,
  seedProfile,
  setConversationStatus,
  smokeSession,
} from '@blotato/database/fixtures'
import { openConsole } from '@blotato/database/local'
import { enqueueEvents, pendingJobs } from '@blotato/database/queue'
import { sandboxTenant, testHistory } from '@blotato/database/sandbox'
import { instagramGraph } from '@blotato/instagram'
import { type EventId, type Keyword, random, type Username } from '@blotato/testing/random'
import { drainTestTenant, processInbox, processOutbox, runJobs } from '@blotato/worker/jobs'
import { serve } from '@hono/node-server'
import { onTestFinished, vi } from 'vitest'
import { api, type WithDatabase } from '../src/http.ts'

type SentDm = Pick<SandboxMessage, 'step_index' | 'event_id' | 'text' | 'username' | 'session_id'>
type Session = Awaited<ReturnType<typeof openSandbox>>
type Automation = { steps: Step[]; keyword: Keyword; openingIndex: number; replyIndex: number; username?: Username }
type Server = Awaited<ReturnType<typeof openServer>>
type LiveProfile = { accountId: string; tenantId: string }
type InSession = { session: Session }
export class TestEnv {
  private sandbox!: Session
  private server?: Server
  private history: import('@blotato/contracts').TestConversation[] = []
  private historyStatuses: number[] = []
  private invalidFilters: number[] = []
  private responses: Response[] = []
  private readonly request = vi.fn<typeof fetch>()
  private freshHistory!: Awaited<ReturnType<typeof testHistory>>
  private snapshot!: Awaited<ReturnType<typeof testHistory>>
  private otherAutomation?: string
  private readonly sessions: string[] = []
  private enqueued = 0
  private pendingAfterAttempt = 0
  private inbox = false
  private outbox = false

  async setupHttpServer(profile?: LiveProfile) {
    this.server = await openServer()
    if (profile) await seedProfile(this.server.db, profile.tenantId, profile.accountId, false)
  }
  async setupAutomation({ shared, tenantId, ...definition }: Automation & { shared?: Session; tenantId?: string }) {
    const session = await openSandbox(definition, this.server, shared?.db, tenantId)
    if (!shared) this.sandbox = session
    return session
  }
  getTenantId() {
    return this.sandbox.tenant_id
  }
  async sendOpeningDm({ session }: InSession) {
    const opening = await session.post({
      event_id: session.openingId,
      username: session.username,
      session_id: session.session_id,
    })
    const state = await opening.json()
    session.conversationId = state.test?.conversation_id
    session.openingStatus = opening.status
  }
  getOpeningStatus({ session }: InSession) {
    return session.openingStatus
  }
  async sendComment({
    session,
    text,
    eventId = random.eventId(),
    sessionId = session.session_id,
    revision = 1,
  }: InSession & { text: string; eventId?: EventId; sessionId?: string; revision?: number }) {
    this.responses.push(
      await session.post({
        type: 'comment.received',
        event_id: eventId,
        text,
        session_id: sessionId,
        username: session.username,
        revision,
      }),
    )
  }
  async setupStatus({ session, status }: { session: Session; status: 'running' | 'failed' }) {
    await setConversationStatus(session.db, sandboxTenant, status)
  }
  async setupExpiration() {
    await expireConversations(this.sandbox.db, sandboxTenant)
  }
  async setupOtherProfile({ eventId, tenantId }: { eventId: EventId; tenantId: string }) {
    const accountId = random.id()
    const { db } = this.sandbox
    await seedProfile(db, tenantId, accountId, false)
    this.enqueued = await enqueueEvents(db, [
      {
        accountId,
        contactId: random.contactId(),
        eventId,
        type: 'dm.received',
        text: random.text(),
        occurredAt: Date.now(),
      },
    ])
  }
  private async saveHistory() {
    this.snapshot = await this.getHistory()
  }

  async sendDm({
    text,
    session,
    eventId = random.eventId(),
    sessionId = session.session_id,
    username = session.username,
    uppercaseIds,
    uppercaseUsername,
    drain,
  }: InSession & {
    text: string
    eventId?: EventId
    sessionId?: string
    username?: Username
    uppercaseIds?: boolean
    uppercaseUsername?: boolean
    drain?: 'missing' | 'throw' | 'expire'
  }) {
    const dm = {
      step_index: session.replyIndex,
      text,
      event_id: formatId(eventId, uppercaseIds),
      session_id: formatId(sessionId, uppercaseIds),
      username: formatUsername(username, uppercaseUsername),
    }
    this.responses.push(
      await session.post(dm, async (id) => {
        if (drain === 'missing') return new Response(null, { status: 404 })
        if (drain === 'throw') throw new Error('drain crashed')
        if (drain === 'expire') await expireConversations(session.db, sandboxTenant)
        return drainTestTenant(session.db, id)
      }),
    )
    return dm
  }
  async redeliverDm({ dm, text = dm.text }: { dm: SentDm; text?: string }) {
    this.responses.push(await this.sandbox.post({ ...dm, text }))
  }
  async raceDms({
    session,
    sessionId,
    eventId,
    text,
  }: {
    session: Session
    sessionId: string
    eventId?: EventId
    text?: string
  }) {
    const input: Partial<SandboxMessage> & { session_id: string } = {
      session_id: sessionId,
      username: session.username,
    }
    if (eventId) input.event_id = eventId
    if (text) Object.assign(input, { step_index: session.replyIndex, text })
    this.responses = await Promise.all([session.post(input), session.post(input)])
  }
  async readForeignHistory({ owner, other }: { owner: Session; other: Session }) {
    const [conversation] = await testHistory(owner.db, owner.tenant_id, owner.session_id)
    this.responses = [
      await other.get({ session_id: owner.session_id }),
      await other.get({ conversation_id: conversation.conversation_id! }),
    ]
  }

  getSortedStatuses() {
    return this.getStatuses().toSorted()
  }
  async startSessionWithDm({
    session,
    username = random.username(),
    sessionId = random.id(),
    eventId = random.eventId(),
  }: InSession & { username?: Username; sessionId?: string; eventId?: EventId }) {
    this.responses.push(await session.post({ session_id: sessionId, username, event_id: eventId }))
  }
  async processJobs() {
    await runJobs(this.sandbox.db, {}, false)
  }
  async redeliverOpeningDm({ session }: InSession) {
    this.responses.push(
      await session.post({
        event_id: session.openingId,
        username: session.username,
        session_id: session.session_id,
      }),
    )
  }
  async borrowSession({ session, sameTenant, text }: InSession & { sameTenant: boolean; text: string }) {
    const { db, post, save, tenant_id } = this.sandbox
    let target = tenant_id
    if (!sameTenant) target = (await commit(db, { type: 'tenant', name: 'Other', handle: random.username() })).tenant_id
    this.otherAutomation = await save(target)
    await this.saveHistory()
    this.responses.push(
      await post({
        step_index: session.replyIndex,
        text,
        username: session.username,
        session_id: session.session_id,
        tenant_id: target,
        automation_id: this.otherAutomation,
      }),
    )
    return target
  }
  getLastEventStatus() {
    return this.snapshot[0].events.at(-1)?.status
  }
  async changeAutomation({ mode }: { mode: string }) {
    const { db, tenant_id, automationId, draft_config } = this.sandbox
    const key = { tenant_id, id: automationId, revision: 1 }
    await this.saveHistory()
    if (mode === 'edit')
      await commit(db, { ...key, type: 'automation', draft_config: { ...draft_config, name: 'Updated' } })
    if (mode === 'archive') await commit(db, { ...key, type: 'archiveAutomation' })
  }
  async discardResponse() {
    await this.responses.at(-1)!.body?.cancel()
    await this.saveHistory()
  }
  async sendDmWithDeferredDrain({ session, text }: InSession & { text: string }) {
    const dm = {
      step_index: session.replyIndex,
      text,
      username: session.username,
      session_id: session.session_id,
      event_id: random.eventId(),
    }
    this.responses.push(await this.sandbox.post(dm, async () => Response.json({ pending: 1 }, { status: 202 })))
    await this.saveHistory()
    this.pendingAfterAttempt = await this.getPendingJobs()
    return dm
  }
  async openSessionsWithDm({ count, text }: { count: number; text: string }) {
    for (let i = 0; i < count; i++) {
      const session_id = random.id()
      this.responses.push(await this.sandbox.post({ session_id, text }))
      this.sessions.unshift(session_id)
    }
  }
  async interruptOpeningDm({ sessionId }: { sessionId: string }) {
    const { post, db, tenant_id } = this.sandbox
    const input = { session_id: sessionId, username: random.username(), event_id: random.eventId() }
    this.responses.push(
      await post(input, undefined, async () => {
        throw new Error('connection lost before enqueue')
      }),
    )
    this.freshHistory = await testHistory(db, tenant_id, input.session_id)
    this.pendingAfterAttempt = await this.getPendingJobs()
    return input
  }
  async retryOpeningDm({ dm }: { dm: Awaited<ReturnType<TestEnv['interruptOpeningDm']>> }) {
    this.responses.push(await this.sandbox.post(dm))
  }
  async setupLiveAutomation({ accountId, tenantId, approval }: LiveProfile & { approval: Sample }) {
    const { db, save } = this.sandbox
    await seedProfile(db, tenantId, accountId, false)
    const key = { tenant_id: tenantId, id: await save(tenantId), revision: 1 }
    await commit(db, { ...key, type: 'approve', runs: [approval] })
    await commit(db, { ...key, type: 'toggle', enabled: true })
  }
  async processLiveDm({
    session,
    eventId = random.eventId(),
    accountId,
    tenantId,
    text = session.keyword,
  }: InSession & LiveProfile & { eventId?: EventId; text?: string }) {
    const { db } = this.sandbox
    this.request.mockResolvedValue(Response.json({ message_id: 'live-question', recipient_id: session.session_id }))
    await this.server?.setRole('api')
    await enqueueEvents(db, [
      {
        accountId,
        contactId: session.session_id,
        eventId,
        text,
        type: 'dm.received',
        occurredAt: Date.now(),
      },
    ])
    await this.server?.setRole('worker')
    this.inbox = await processInbox(db, tenantId)
    this.outbox = await processOutbox(db, () => instagramGraph(accountId, 'test-token', this.request), tenantId)
  }
  async getRequestOutcome() {
    return { statuses: this.getStatuses(), pendingJobs: await this.getPendingJobs() }
  }
  getStatuses() {
    return this.responses.map((response) => response.status)
  }
  getStatus({ attempt = -1 }: { attempt?: number } = {}) {
    return this.responses.at(attempt)!.status
  }
  getConversationId() {
    return this.sandbox.conversationId
  }
  getAutomationId() {
    return this.sandbox.automationId
  }
  getOtherAutomationId() {
    return this.otherAutomation
  }
  getSessionId() {
    return this.sandbox.session_id
  }
  getResponseBody({ attempt = -1 }: { attempt?: number } = {}) {
    return this.responses.at(attempt)!.clone().json()
  }
  getResponseBodies() {
    return Promise.all(this.responses.map((r) => r.clone().json()))
  }
  getResponseText() {
    return this.responses.at(-1)!.clone().text()
  }
  async getResponseConversationId() {
    return (await this.getResponseBody()).test.conversation_id
  }
  async getStepIndex({ session, sessionId = session.session_id }: InSession & { sessionId?: string }) {
    const rows = await this.getConversations()
    return rows.find((row) => row.sandbox_session_id === sessionId)?.step_index
  }
  async getResponseStepIndex({ attempt = -1 }: { attempt?: number } = {}) {
    return (await this.getResponseBody({ attempt })).index ?? null
  }
  getSnapshot() {
    return this.snapshot
  }
  getFreshHistory() {
    return this.freshHistory
  }

  async getEventStatuses() {
    return (await this.getHistory())[0].events.map((e) => e.status)
  }
  getHistory({ sessionId }: { sessionId?: string } = {}) {
    return testHistory(this.sandbox.db, this.sandbox.tenant_id, sessionId ?? this.sandbox.session_id)
  }
  async getDms({ sessionId }: { sessionId: string }) {
    const [history] = await this.getHistory({ sessionId })
    return history.events.filter((e) => e.type === 'dm.received')
  }
  getOtherHistory({ tenantId }: { tenantId: string }) {
    return testHistory(this.sandbox.db, tenantId, this.sandbox.session_id)
  }
  async getConversations() {
    await this.server?.setRole('worker')
    return conversations(this.sandbox.db, sandboxTenant)
  }
  async getLiveConversations({ tenantId }: { tenantId: string }) {
    await this.server?.setRole('worker')
    return conversations(this.sandbox.db, tenantId)
  }
  async getActions() {
    await this.server?.setRole('worker')
    return actions(this.sandbox.db, sandboxTenant)
  }
  async getLiveActions({ tenantId }: { tenantId: string }) {
    await this.server?.setRole('worker')
    return actions(this.sandbox.db, tenantId)
  }
  async getInteractions() {
    await this.server?.setRole('worker')
    return interactions(this.sandbox.db, sandboxTenant)
  }
  async getLiveInteractions({ tenantId }: { tenantId: string }) {
    await this.server?.setRole('worker')
    return interactions(this.sandbox.db, tenantId)
  }
  getPendingJobs() {
    return pendingJobs(this.sandbox.db, sandboxTenant)
  }
  getLiveJobs({ tenantId }: { tenantId: string }) {
    return pendingJobs(this.sandbox.db, tenantId)
  }
  getEnqueuedCount() {
    return this.enqueued
  }
  getPendingAfterAttempt() {
    return this.pendingAfterAttempt
  }
  getSessions() {
    return this.sessions
  }
  private allSessions() {
    return testHistory(this.sandbox.db, this.sandbox.tenant_id)
  }
  async getRecentSessions() {
    return (await this.allSessions()).map((row) => row.session_id)
  }
  async getDistinctConversations() {
    return new Set((await this.allSessions()).map((row) => row.conversation_id)).size
  }
  async getActionStepsByConversation() {
    const actions = await this.getActions()
    return (await this.allSessions()).map(({ conversation_id }) =>
      actions.filter((action) => action.conversation_id === conversation_id).map((action) => action.step_index),
    )
  }
  async getConversationStatuses() {
    return (await this.allSessions()).map((row) => row.status)
  }
  getFilteredHistory({ latestSession = false }: { latestSession?: boolean } = {}) {
    let session: string | undefined
    if (latestSession) session = this.sessions[0]
    return testHistory(this.sandbox.db, this.sandbox.tenant_id, session, this.getConversationId())
  }
  getInboxProcessed() {
    return this.inbox
  }
  getOutboxProcessed() {
    return this.outbox
  }
  getSendCount() {
    return this.request.mock.calls.length
  }
  getSentDm() {
    return new Request(...this.request.mock.calls[0]).json()
  }
  async getOnlyTestReceipts() {
    return (await this.getActions()).every((a) => a.result_id?.startsWith('test:'))
  }
  async requestHistory({ tenantId, filter = '' }: { tenantId: string; filter?: string }) {
    const response = await this.server!.history(`tenant_id=${tenantId}${filter}`)
    this.historyStatuses.push(response.status)
    this.history = await response.json()
  }
  async requestConversations({ tenantId, includeTests = false }: { tenantId: string; includeTests?: boolean }) {
    const query = new URLSearchParams({ tenant_id: tenantId })
    if (includeTests) query.set('include_tests', 'true')
    this.responses.push(await this.server!.conversations(query))
  }
  getHistoryStatuses() {
    return this.historyStatuses
  }
  getRequestedHistory() {
    return this.history
  }
  getSerializedHistory() {
    return JSON.stringify(this.history)
  }
  async requestFilters({ queries }: { queries: string[] }) {
    for (const query of queries) this.invalidFilters.push((await this.server!.history(query)).status)
  }
  getInvalidFilters() {
    return this.invalidFilters
  }

  async approve({ input, replies }: Sample) {
    await this.server?.setRole('console')
    const { db, tenant_id, automationId: id } = this.sandbox
    await commit(db, { tenant_id, id, revision: 1, type: 'approve', runs: [{ input, replies }] })
  }
  async enable() {
    await this.server?.setRole('console')
    const { db, tenant_id, automationId: id } = this.sandbox
    await commit(db, { tenant_id, id, revision: 1, type: 'toggle', enabled: true })
  }
  async getConsole() {
    await this.server?.setRole('console')
    return readConsole(this.sandbox.db)
  }
}

function formatId(id: string, uppercase = false) {
  if (uppercase) return id.toUpperCase()
  return id
}
function formatUsername(username: Username, uppercase = false) {
  if (uppercase) return `@${username.toUpperCase()}`
  return username
}

async function openServer() {
  const { db, setRole } = await smokeSession()
  const connect =
    (role: 'api' | 'worker' | 'console'): WithDatabase =>
    async (run) => {
      await setRole(role)
      return run(db)
    }
  const server = serve({
    fetch: (request) =>
      api.fetch(request, {
        consoleAllowed: true,
        settings: {},
        withConsole: connect('console'),
        withDatabase: connect('api'),
        drain: (id) => connect('worker')((db) => drainTestTenant(db, id)),
        wake() {
          throw new Error('Sandbox must never wake live deliveries.')
        },
      }),
    hostname: '127.0.0.1',
    port: 0,
    overrideGlobalObjects: false,
  })
  onTestFinished(async () => {
    server.close()
    await db.destroy()
  })

  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test server')
  const { port } = address

  const history = (query: string) => fetch(`http://127.0.0.1:${port}/api/sandbox?${query}`)
  const post = (body: string) =>
    fetch(`http://127.0.0.1:${port}/api/sandbox`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    })
  const conversations = (query: URLSearchParams) => fetch(`http://127.0.0.1:${port}/api/conversations?${query}`)
  return { db, setRole, history, conversations, post }
}

async function openSandbox(
  { steps, keyword, openingIndex, replyIndex, username = random.username() }: Automation,
  server?: Server,
  shared?: Server['db'],
  tenantId?: string,
) {
  const db = shared ?? server?.db ?? (await openConsole())
  if (!shared && !server) onTestFinished(() => db.destroy())
  await server?.setRole('console')
  const session_id = random.id()
  const tenant_id =
    tenantId ?? (await commit(db, { type: 'tenant', name: 'Shop', handle: random.username() })).tenant_id
  const draft_config = { name: 'Pricing', cover: 0, steps }
  async function save(tenant_id: string) {
    const saved = await commit(db, { type: 'automation', tenant_id, draft_config })
    return saved.automationId!
  }
  const automationId = await save(tenant_id)
  const withDatabase: WithDatabase = (run) => run(db)

  function bindings(drain: (id: string) => Promise<Response>, connection = withDatabase) {
    return {
      settings: {},
      consoleAllowed: true,
      withConsole: withDatabase,
      withDatabase: connection,
      drain,
      wake() {
        throw new Error('Unexpected live delivery')
      },
    }
  }
  function post(
    overrides: Partial<SandboxMessage> & { session_id: string },
    drain = (id: string) => drainTestTenant(db, id),
    connection = withDatabase,
  ) {
    const body = JSON.stringify({
      tenant_id,
      automation_id: automationId,
      revision: 1,
      event_id: random.eventId(),
      username: random.username(),
      type: 'dm.received',
      step_index: openingIndex,
      text: keyword,
      ...overrides,
    })
    if (server) return server.post(body)
    const request = new Request('https://example.org/api/sandbox', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    })
    return api.fetch(request, bindings(drain, connection))
  }
  function get(query: Record<string, string>) {
    const url = new URL('https://example.org/api/sandbox')
    url.search = new URLSearchParams({ tenant_id, ...query }).toString()
    return api.fetch(
      new Request(url),
      bindings(async () => new Response(null)),
    )
  }
  return {
    db,
    post,
    get,
    tenant_id,
    session_id,
    automationId,
    save,
    draft_config,
    keyword,
    username,
    replyIndex,
    openingId: random.eventId(),
    openingStatus: 0,
    conversationId: '',
  }
}
