import { entityId } from '@bloatato/contracts'
import { instagramTokens, log, type Settings } from '@bloatato/contracts/settings'
import type { Database } from '@bloatato/database'
import { ack, archiveInbox, inboxMessage, pendingJobs, read } from '@bloatato/database/queue'
import {
  atomic,
  claimAction,
  deliveryCandidates,
  deliveryProfile,
  expireWaits,
  finishAction,
  type Result,
  receiveEvent,
  recordDeliveryHistory,
} from '@bloatato/database/runtime'
import {
  type HistoryResult,
  InstagramApiError,
  type InstagramClient,
  instagramGraph,
  type MessageReceipt,
} from '@bloatato/instagram'

type ClientFor = (account: string) => InstagramClient | undefined

export async function processInbox(db: Database, tenant?: string) {
  const outcome = await atomic(db, async (trx) => {
    const row = await read(db, 'inbox', tenant, trx)
    if (!row) return
    const message = inboxMessage.safeParse(row.message)
    if (!message.success) {
      await archiveInbox(db, row.id, trx)
      return { queue_id: row.id, status: 'invalid' }
    }
    const [run] = await receiveEvent(db, message.data.event, message.data, trx)
    await ack(db, 'inbox', row.id, trx)
    return {
      tenant_id: row.message.tenant_id,
      queue_id: row.id,
      conversation_id: run?.id,
      step_index: run?.step_index,
      status: run?.status ?? 'consumed',
    }
  })
  if (outcome) log('inbox', outcome)
  return !!outcome
}

type Claim = NonNullable<Awaited<ReturnType<typeof claimAction>>>
function dmResult(receipt: MessageReceipt, contactId: string): Result {
  if (receipt.recipientId !== contactId) return { error: 'unknown' }
  return { resultId: receipt.messageId }
}

async function send(client: InstagramClient, claim: Claim): Promise<Result> {
  const { step, recipient } = claim
  try {
    if (step.type === 'comment.send') {
      if (!recipient.comment_id) return { error: 'permanent' }
      return { resultId: await client.replyToComment(recipient.comment_id, step.text) }
    }
    if (recipient.id !== undefined) return dmResult(await client.sendMessage(recipient.id, step.text), claim.contactId)
    return dmResult(await client.sendPrivateReply(recipient.comment_id, step.text), claim.contactId)
  } catch (error) {
    // A timeout or server failure may have happened after acceptance.
    if (error instanceof InstagramApiError) {
      if (error.status === 429 || (error.status === 400 && [4, 17, 32, 613].includes(error.code ?? 0)))
        return { error: 'transient' }
      if ([400, 401, 403, 404, 422].includes(error.status)) return { error: 'permanent' }
    }
    return { error: 'unknown' }
  }
}

export async function processOutbox(db: Database, clientFor: ClientFor, tenant?: string) {
  const job = await atomic(db, async (trx) => {
    const row = await read(db, 'outbox', tenant, trx)
    if (!row) return
    const { tenant_id } = row.message
    const account = await deliveryProfile(db, tenant_id, trx)
    if (account?.test) {
      // No network boundary. Commit the synthetic receipt, transition and ack together.
      const claim = await claimAction(db, row.message, trx)
      if (claim) await finishAction(db, claim, { resultId: `test:${claim.conversation_id}:${claim.step_index}` }, trx)
      await ack(db, 'outbox', row.id, trx)
      return { skipped: true } as const
    }
    const client = account?.instagram_account_id && clientFor(account.instagram_account_id)
    if (!client || client.accountId !== account?.instagram_account_id) {
      log('delivery.unconfigured', { tenant_id, queue_id: row.id })
      return { skipped: true } as const
    }
    const claim = await claimAction(db, row.message, trx)
    if (!claim) {
      await ack(db, 'outbox', row.id, trx)
      return { skipped: true } as const
    }
    return { client, claim, id: row.id }
  })
  if (!job) return false
  if (job.skipped) return true
  const { client, claim, id } = job
  const result = await send(client, claim)
  const completed = await atomic(db, async (trx) => {
    const run = await finishAction(db, claim, result, trx)
    await ack(db, 'outbox', id, trx)
    return run
  })
  const { tenant_id, conversation_id, step_index, attempts } = claim
  function deliveryStatus() {
    if (!completed) return 'stale'
    if ('resultId' in result) {
      if (completed.step_index === step_index) return 'unknown'
      return 'accepted'
    }
    if (completed.status === 'failed') return 'failed'
    return result.error
  }
  log('delivery', {
    tenant_id,
    conversation_id,
    step_index,
    attempts,
    queue_id: id,
    status: deliveryStatus(),
  })
  return true
}

export async function drainTestTenant(db: Database, tenant_id: string): Promise<Response> {
  if (!entityId.safeParse(tenant_id).success) return new Response(null, { status: 400 })
  const profile = await deliveryProfile(db, tenant_id)
  if (!profile?.test) return new Response(null, { status: 404 })
  await expireWaits(db, tenant_id)
  const end = Date.now() + 12_000
  while (Date.now() < end) {
    const input = await processInbox(db, tenant_id)
    const output = await processOutbox(db, () => undefined, tenant_id)
    if (!input && !output) break
  }
  const pending = await pendingJobs(db, tenant_id)
  if (pending) return Response.json({ tenant_id, pending }, { status: 202 })
  return Response.json({ tenant_id, pending })
}

// Read Instagram outside the transaction. Competing workers can look, but only one may commit.
export async function reconcileDeliveries(db: Database, client: Pick<InstagramClient, 'accountId' | 'lookupDelivery'>) {
  const candidates = await deliveryCandidates(db, client.accountId)
  const outcomes = []
  for (const candidate of candidates) {
    const { tenant_id, conversation_id, step_index } = candidate
    const step = candidate.steps[step_index]
    if (step.kind !== 'action') continue
    const { text, type } = step
    const attemptedAt = candidate.retried_at ?? candidate.attempted_at
    async function observe(): Promise<HistoryResult | { status: 'unavailable' }> {
      if (!attemptedAt) return { status: 'incomplete' }
      try {
        if (type === 'comment.send') {
          return await client.lookupDelivery({
            text,
            attemptedAt,
            type,
            commentId: candidate.last_comment_id ?? candidate.event_id,
          })
        }
        return await client.lookupDelivery({ text, attemptedAt, type, contactId: candidate.contact_id })
      } catch {
        return { status: 'unavailable' }
      }
    }
    const observation = await observe()
    const status = await recordDeliveryHistory(db, client.accountId, candidate, observation)
    if (status) outcomes.push({ tenant_id, conversation_id, step_index, status })
    if (observation.status === 'unavailable') break
  }
  return outcomes
}

function credentials(raw?: string) {
  return instagramTokens.parse(JSON.parse(raw || '{}'))
}

function jobBudget(recover: boolean) {
  if (recover) return { duration: 240_000, limit: 100 }
  return { duration: 12_000, limit: 12 }
}

export async function runJobs(db: Database, env: Settings, recover: boolean, request?: typeof fetch) {
  const tokens = credentials(env.INSTAGRAM_TOKENS)
  const { duration, limit } = jobBudget(recover)
  if (recover) {
    await expireWaits(db)
    const history = { ...credentials(env.INSTAGRAM_HISTORY_TOKENS), ...tokens }
    for (const [account, token] of Object.entries(history)) {
      const results = await reconcileDeliveries(db, instagramGraph(account, token, request))
      for (const result of results) log('history', result)
    }
  }
  const clientFor: ClientFor = (account) => {
    if (Object.hasOwn(tokens, account)) return instagramGraph(account, tokens[account], request)
    return undefined
  }
  // Bound work per invocation. Remaining messages stay durable for the next pass.
  const end = Date.now() + duration
  for (let i = 0; i < limit && Date.now() < end; i++) {
    const input = await processInbox(db)
    const output = await processOutbox(db, clientFor)
    if (!input && !output) break
  }
}
