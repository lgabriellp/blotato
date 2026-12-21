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
import { type DeliveryLookup, instagramGraph } from '@bloatato/instagram'
import { dm, incoming, link, reply, trigger, wait } from '@bloatato/testing/pricing'
import { afterAll, expect, test } from 'vitest'
import { reconcileDeliveries } from '../src/jobs.ts'

const db = await openConsole()
afterAll(() => db.destroy())

const event = {
  type: 'comment.received' as const,
  occurredAt: 1700000000000,
  accountId: 'shop',
  contactId: 'mia',
  eventId: 'c',
  mediaId: 'post',
  text: 'pricing',
}
const message = {
  type: 'dm.received' as const,
  get occurredAt() {
    return Date.now()
  },
  accountId: 'shop',
  contactId: 'mia',
  eventId: 'm',
  text: 'mia@example.org',
}

const stale = new Date('2026-06-01T10:00:00.000Z')

test.concurrent('recovers a comment and a lost private reply from history, then routes the next DM exactly once', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.recoverInterruptedReplies()

  expect(env.getCommentRecovery()).toMatchObject([{ status: 'matched', step_index: 1 }])
  expect(env.getLateReceipt()).toBeUndefined()
  expect(env.getPromptRecovery()).toMatchObject([{ status: 'matched', step_index: 2 }])
  expect(env.getDuplicateRecovery()).toEqual([])
  expect(env.getRequests()).toEqual([
    'GET /v27.0/c/replies',
    'GET /v27.0/me/conversations',
    'GET /v27.0/thread',
    'GET /v27.0/prompt',
  ])
  expect(env.getWaiting()).toMatchObject({ status: 'waiting', step_index: 3, expires_at: env.getPending()?.expires_at })
  expect(env.getReplayedReply()).toEqual([])
  expect(env.getResumed()).toMatchObject({ step_index: 4, id: env.getRun().id })
  expect(env.getActions()).toMatchObject([
    { status: 'accepted', result_id: 'public', attempts: 1, history_status: 'matched' },
    { status: 'accepted', result_id: 'prompt', attempts: 1, history_status: 'matched' },
    { status: 'pending', attempts: 0 },
  ])
})

test.concurrent('rechecks missing, ambiguous or inaccessible history without sending again or reusing a receipt', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.retryHistory()

  expect(env.getEarlyCheck()).toEqual([])
  expect(env.getUnrelatedCheck()).toEqual([])
  expect(env.getChecks()).toMatchObject([
    [{ status: 'unavailable' }],
    [{ status: 'not_found' }],
    [{ status: 'ambiguous' }],
    [{ status: 'matched' }],
  ])
  expect(env.getImmediateRetries()).toEqual(Array(4).fill([]))
  expect(env.getDuplicateClaims()).toEqual(Array(4).fill(undefined))
  expect(env.getLookups()).toHaveLength(4)
  expect(env.getFirstLookup()).toEqual({
    type: 'dm.send',
    contactId: message.contactId,
    text: dm.text,
    attemptedAt: stale,
  })
  expect(env.getConversations()).toMatchObject([{ status: 'completed' }])
})

test.concurrent.each([
  ['workers', 1, 2, 'workers'],
  ['receipt', 0, 2, 'direct'],
  ['disable', 0, 1, null],
] as const)(
  'history results cannot advance cancelled work, race a receipt or advance twice (%s)',
  async (race, advances, count, receipt) => {
    const env = new TestEnv()
    await env.setupTenant()

    await env.raceRecovery({ race })

    expect(env.getAdvances()).toHaveLength(advances)
    expect(env.getRecordedActions()).toHaveLength(count)
    expect(env.getReceipt()).toBe(receipt)
  },
)

test.concurrent('ROB-05 a prompt expires while its history lookup is in flight', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.expireDuringLookup()

  expect(env.getResults()).toEqual([])
  expect(env.getExpiredConversations()).toMatchObject([{ id: env.getInterruptedRun().id, status: 'expired' }])
  expect(env.getExpiredActions()).toMatchObject([{ status: 'unknown', attempts: 1, result_id: null }])
})

test.concurrent('ROB-36 a history sweep leaves the 21st candidate for the next invocation', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.sweepHistory()

  expect(env.getFirst()).toHaveLength(20)
  expect(env.getSecond()).toHaveLength(1)
  expect(env.getUniqueConversations()).toBe(21)
  expect(env.getThird()).toEqual([])
  expect(env.getCompleted()).toHaveLength(21)
})

test.concurrent('ROB-37 repeated history outages preserve one send attempt until recovery', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.recoverAfterOutages()

  expect(env.getFailures()).toMatchObject(Array(3).fill([{ status: 'unavailable' }]))
  expect(env.getClaims()).toEqual(Array(3).fill(undefined))
  expect(env.getPendingActions()).toMatchObject(Array(3).fill([{ status: 'unknown', attempts: 1, result_id: null }]))
  expect(env.getRecoveredActions()).toMatchObject([{ status: 'accepted', attempts: 1, result_id: 'restored' }])
  expect(env.getRecoveredConversations()).toMatchObject([
    { id: env.getInterruptedConversation().id, status: 'completed' },
  ])
})

class TestEnv {
  private tenant!: Awaited<ReturnType<typeof createTenant>>
  async setupTenant() {
    this.tenant = await createTenant()
  }
  private recoverInterruptedRepliesResult!: Awaited<ReturnType<typeof recoverInterruptedReplies>>
  async recoverInterruptedReplies() {
    this.recoverInterruptedRepliesResult = await recoverInterruptedReplies(this.tenant)
  }
  getPending = () => this.recoverInterruptedRepliesResult.pending
  getRun = () => this.recoverInterruptedRepliesResult.run
  getCommentRecovery = () => this.recoverInterruptedRepliesResult.commentRecovery
  getLateReceipt = () => this.recoverInterruptedRepliesResult.lateReceipt
  getPromptRecovery = () => this.recoverInterruptedRepliesResult.promptRecovery
  getDuplicateRecovery = () => this.recoverInterruptedRepliesResult.duplicateRecovery
  getRequests = () => this.recoverInterruptedRepliesResult.requests
  getWaiting = () => this.recoverInterruptedRepliesResult.waiting
  getResumed = () => this.recoverInterruptedRepliesResult.resumed
  getReplayedReply = () => this.recoverInterruptedRepliesResult.replayedReply
  getActions = () => this.recoverInterruptedRepliesResult.actions

  private retryHistoryResult!: Awaited<ReturnType<typeof retryHistory>>
  async retryHistory() {
    this.retryHistoryResult = await retryHistory(this.tenant)
  }
  getEarlyCheck = () => this.retryHistoryResult.earlyCheck
  getUnrelatedCheck = () => this.retryHistoryResult.unrelatedCheck
  getChecks = () => this.retryHistoryResult.checks
  getImmediateRetries = () => this.retryHistoryResult.immediateRetries
  getDuplicateClaims = () => this.retryHistoryResult.duplicateClaims
  getLookups = () => this.retryHistoryResult.lookups
  getFirstLookup = () => this.retryHistoryResult.firstLookup
  getConversations = () => this.retryHistoryResult.conversations

  private raceRecoveryResult!: Awaited<ReturnType<typeof raceRecovery>>
  async raceRecovery(options: { race: 'workers' | 'receipt' | 'disable' }) {
    this.raceRecoveryResult = await raceRecovery(this.tenant, options)
  }
  getAdvances = () => this.raceRecoveryResult.advances
  getRecordedActions = () => this.raceRecoveryResult.actionCount
  getReceipt = () => this.raceRecoveryResult.receipt

  private expireDuringLookupResult!: Awaited<ReturnType<typeof expireDuringLookup>>
  async expireDuringLookup() {
    this.expireDuringLookupResult = await expireDuringLookup(this.tenant)
  }
  getInterruptedRun = () => this.expireDuringLookupResult.run
  getResults = () => this.expireDuringLookupResult.results
  getExpiredConversations = () => this.expireDuringLookupResult.conversations
  getExpiredActions = () => this.expireDuringLookupResult.actions

  private sweepHistoryResult!: Awaited<ReturnType<typeof sweepHistory>>
  async sweepHistory() {
    this.sweepHistoryResult = await sweepHistory(this.tenant)
  }
  getFirst = () => this.sweepHistoryResult.first
  getSecond = () => this.sweepHistoryResult.second
  getUniqueConversations = () => this.sweepHistoryResult.uniqueConversations
  getThird = () => this.sweepHistoryResult.third
  getCompleted = () => this.sweepHistoryResult.completed

  private recoverAfterOutagesResult!: Awaited<ReturnType<typeof recoverAfterOutages>>
  async recoverAfterOutages() {
    this.recoverAfterOutagesResult = await recoverAfterOutages(this.tenant)
  }
  getInterruptedConversation = () => this.recoverAfterOutagesResult.run
  getFailures = () => this.recoverAfterOutagesResult.failures
  getClaims = () => this.recoverAfterOutagesResult.claims
  getPendingActions = () => this.recoverAfterOutagesResult.pendingActions
  getRecoveredActions = () => this.recoverAfterOutagesResult.recoveredActions
  getRecoveredConversations = () => this.recoverAfterOutagesResult.conversations
}

async function createTenant() {
  const tenant_id = crypto.randomUUID()
  await seedProfile(db, tenant_id, `account-${tenant_id}`, false)
  return { tenant_id }
}

function receive(tenant_id: string, input: Parameters<typeof receiveEvent>[1]) {
  return receiveEvent(db, { ...input, accountId: `account-${tenant_id}` })
}

function actionKey(run: { tenant_id: string; id: string; step_index: number }) {
  return { tenant_id: run.tenant_id, conversation_id: run.id, step_index: run.step_index }
}
async function enable(tenant_id: string, steps = [trigger, reply, dm, wait, link]) {
  const { automationId } = await commit(db, {
    type: 'automation',
    tenant_id,
    draft_config: { name: 'Pricing', cover: 0, steps },
  })
  const key = { tenant_id, id: automationId!, revision: 1 }
  const replies = steps
    .slice(1)
    .filter((s) => s.kind === 'trigger')
    .map((s) => {
      if (s.type === 'comment.received') return s.keyword
      return message.text
    })
  await commit(db, { ...key, type: 'approve', runs: [{ input: 'pricing', replies }] })
  await commit(db, { ...key, type: 'toggle', enabled: true })
  return key
}
async function interrupt(run: Parameters<typeof actionKey>[0]) {
  const claim = (await claimAction(db, actionKey(run)))!
  await setAttempt(db, run.tenant_id, stale, run.step_index)
  return claim
}

async function recoverInterruptedReplies(tenant: Awaited<ReturnType<typeof createTenant>>) {
  const { tenant_id } = tenant
  const accountId = `account-${tenant_id}`
  await enable(tenant_id)
  const [run] = await receive(tenant_id, event)
  const first = await interrupt(run)
  const calls: string[] = []
  const client = instagramGraph(accountId, 'test-token', async (input, init) => {
    const path = new URL(String(input)).pathname
    calls.push(`${init?.method} ${path}`)
    const from = { id: accountId }
    const created_time = stale.toISOString()
    if (path.endsWith('/replies'))
      return Response.json({ data: [{ id: 'public', from, text: reply.text, timestamp: created_time }] })
    if (path.endsWith('/conversations')) return Response.json({ data: [{ id: 'thread' }] })
    if (path.endsWith('/thread'))
      return Response.json({ id: 'thread', messages: { data: [{ id: 'prompt', created_time }] } })
    return Response.json({
      id: 'prompt',
      created_time,
      from,
      to: { data: [{ id: event.contactId }] },
      message: dm.text,
    })
  })
  const commentRecovery = await reconcileDeliveries(db, client)
  const lateReceipt = await finishAction(db, first, { resultId: 'late' })
  const prompt = await interrupt({ ...run, step_index: 2 })
  const pending = await finishAction(db, prompt, { error: 'unknown' })
  const promptRecovery = await reconcileDeliveries(db, client)
  const duplicateRecovery = await reconcileDeliveries(db, client)

  const [waiting] = await conversations(db, tenant_id)

  const answer = { ...message, replyTo: 'prompt' }
  const [resumed] = await receive(tenant_id, answer)
  const replayedReply = await receive(tenant_id, answer)

  const observedActions = await actions(db, tenant_id)

  return {
    pending,
    run,
    commentRecovery,
    lateReceipt,
    promptRecovery,
    duplicateRecovery,
    requests: calls,
    waiting,
    resumed,
    replayedReply,
    actions: observedActions,
  }
}

async function retryHistory(tenant: Awaited<ReturnType<typeof createTenant>>) {
  const checks = []
  const immediateRetries = []
  const duplicateClaims = []

  const { tenant_id } = tenant
  const accountId = `account-${tenant_id}`
  await enable(tenant_id, [incoming, dm, dm])
  const [run] = await receive(tenant_id, message)
  const sent = (await claimAction(db, actionKey(run)))!
  const second = (await finishAction(db, sent, { resultId: 'used' }))!
  const claim = (await claimAction(db, actionKey(second)))!
  const lookups: DeliveryLookup[] = []
  const lookupDelivery = async (q: DeliveryLookup) => {
    lookups.push(q)
    if (lookups.length === 1) throw new Error('offline')
    if (lookups.length === 2) return { status: 'not_found' as const }
    if (lookups.length === 3) return { status: 'matched' as const, resultId: 'used' }
    return { status: 'matched' as const, resultId: 'confirmed' }
  }
  const client = { accountId, lookupDelivery }
  const earlyCheck = await reconcileDeliveries(db, client)
  await setAttempt(db, tenant_id, stale, 2)
  const unrelatedCheck = await reconcileDeliveries(db, { accountId: 'unlinked', lookupDelivery })
  for (let attempt = 0; attempt < 4; attempt++) {
    checks.push(await reconcileDeliveries(db, client))
    immediateRetries.push(await reconcileDeliveries(db, client))
    duplicateClaims.push(await claimAction(db, claim))
    await ageHistoryCheck(db, tenant_id, 2)
  }

  const firstLookup = lookups[0]
  const observedConversations = await conversations(db, tenant_id)

  return {
    earlyCheck,
    unrelatedCheck,
    checks,
    immediateRetries,
    duplicateClaims,
    lookups,
    firstLookup,
    conversations: observedConversations,
  }
}

async function raceRecovery(
  tenant: Awaited<ReturnType<typeof createTenant>>,
  { race }: { race: 'workers' | 'receipt' | 'disable' },
) {
  const { tenant_id } = tenant
  const accountId = `account-${tenant_id}`
  const key = await enable(tenant_id, [trigger, reply, dm])

  const [run] = await receive(tenant_id, { ...event, eventId: race, contactId: race })
  const claim = await interrupt(run)
  const client = {
    accountId,
    lookupDelivery: async () => {
      if (race === 'disable') await commit(db, { ...key, type: 'toggle', enabled: false })
      if (race === 'receipt') await finishAction(db, claim, { resultId: 'direct' })
      return { status: 'matched' as const, resultId: race }
    },
  }
  const checks = [reconcileDeliveries(db, client)]
  if (race === 'workers') checks.push(reconcileDeliveries(db, client))
  const results = (await Promise.all(checks)).flat()

  const records = (await actions(db, tenant_id)).filter((action) => action.conversation_id === run.id)

  const observedReceipt = records[0].result_id

  return { advances: results, actionCount: records, receipt: observedReceipt }
}

async function expireDuringLookup(tenant: Awaited<ReturnType<typeof createTenant>>) {
  const { tenant_id } = tenant

  await enable(tenant_id, [trigger, dm, wait, link])
  const [run] = await receive(tenant_id, event)
  await interrupt(run)
  const result = await reconcileDeliveries(db, {
    accountId: `account-${tenant_id}`,
    async lookupDelivery() {
      await expireConversations(db, tenant_id)
      return { status: 'matched', resultId: 'late' }
    },
  })

  const observedConversations = await conversations(db, tenant_id)
  const observedActions = await actions(db, tenant_id)

  return { run, results: result, conversations: observedConversations, actions: observedActions }
}

async function sweepHistory(tenant: Awaited<ReturnType<typeof createTenant>>) {
  const { tenant_id } = tenant

  await enable(tenant_id, [incoming, dm])
  for (let i = 0; i < 21; i++) {
    const [run] = await receive(tenant_id, { ...message, contactId: `contact-${i}`, eventId: `dm-${i}` })
    await claimAction(db, actionKey(run))
  }
  await setAttempt(db, tenant_id, stale)
  const client = {
    accountId: `account-${tenant_id}`,
    async lookupDelivery(query: DeliveryLookup) {
      if (query.type !== 'dm.send') throw new Error('Expected a DM')
      return { status: 'matched' as const, resultId: `receipt-${query.contactId}` }
    },
  }
  const first = await reconcileDeliveries(db, client)
  const second = await reconcileDeliveries(db, client)

  const uniqueConversations = new Set([...first, ...second].map((row) => row.conversation_id)).size
  const third = await reconcileDeliveries(db, client)
  const observedCompleted = (await conversations(db, tenant_id)).filter((row) => row.status === 'completed')

  return { first, second, uniqueConversations, third, completed: observedCompleted }
}

async function recoverAfterOutages(tenant: Awaited<ReturnType<typeof createTenant>>) {
  const failures = []
  const claims = []
  const pendingActions = []
  const { tenant_id } = tenant

  await enable(tenant_id, [incoming, dm])
  const [run] = await receive(tenant_id, message)
  const claim = await interrupt(run)
  const accountId = `account-${tenant_id}`
  for (let sweep = 0; sweep < 3; sweep++) {
    const result = await reconcileDeliveries(db, {
      accountId,
      async lookupDelivery() {
        throw new Error('offline')
      },
    })
    failures.push(result)
    claims.push(await claimAction(db, claim))
    pendingActions.push(await actions(db, tenant_id))
    await ageHistoryCheck(db, tenant_id, run.step_index)
  }
  await reconcileDeliveries(db, {
    accountId,
    async lookupDelivery() {
      return { status: 'matched', resultId: 'restored' }
    },
  })
  const recoveredActions = await actions(db, tenant_id)
  const observedConversations = await conversations(db, tenant_id)

  return { run, failures, claims, pendingActions, recoveredActions, conversations: observedConversations }
}
