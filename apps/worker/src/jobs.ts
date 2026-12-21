import { log, type Settings } from '@bloatato/contracts/settings'
import type { Database } from '@bloatato/database'
import { ack, pendingJobs, read } from '@bloatato/database/queue'
import {
  claimAction,
  expireWaits,
  finishAction,
  type Result,
  receiveEvent,
  reconcileDeliveries,
} from '@bloatato/database/runtime'
import { InstagramApiError, type InstagramClient, instagramGraph } from '@bloatato/instagram'
import { z } from 'zod'

type ClientFor = (account: string) => InstagramClient | undefined

export async function processInbox(db: Database, tenant?: string) {
  const outcome = await db.transaction().execute(async (trx) => {
    const row = await read(trx, 'inbox', tenant)
    if (!row) return
    const [run] = await receiveEvent(trx, row.message.event, row.message)
    await ack(trx, 'inbox', row.id)
    return {
      tenant_id: row.message.tenant_id,
      queue_id: row.id,
      execution_id: run?.id,
      step_index: run?.step_index,
      status: run?.status ?? 'consumed',
    }
  })
  if (outcome) log('inbox', outcome)
  return !!outcome
}

type Claim = NonNullable<Awaited<ReturnType<typeof claimAction>>>
async function send(client: InstagramClient, claim: Claim): Promise<Result> {
  const { step, recipient } = claim
  try {
    if (step.type === 'comment.send') {
      if (!recipient.comment_id) return { error: 'permanent' }
      return { resultId: await client.replyToComment(recipient.comment_id, step.text) }
    }
    const receipt =
      recipient.id !== undefined
        ? await client.sendMessage(recipient.id, step.text)
        : await client.sendPrivateReply(recipient.comment_id, step.text)
    return { resultId: receipt.messageId }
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
  const job = await db.transaction().execute(async (trx) => {
    const row = await read(trx, 'outbox', tenant)
    if (!row) return
    const { tenant_id } = row.message
    const account = await trx
      .selectFrom('tenants')
      .select(['instagram_account_id', 'test'])
      .where('tenant_id', '=', tenant_id)
      .executeTakeFirst()
    if (account?.test) {
      // No network boundary. Commit the synthetic receipt, transition and ack together.
      const claim = await claimAction(trx, row.message)
      if (claim) await finishAction(trx, claim, { resultId: `test:${claim.execution_id}:${claim.step_index}` })
      await ack(trx, 'outbox', row.id)
      return { skipped: true } as const
    }
    const client = account?.instagram_account_id && clientFor(account.instagram_account_id)
    if (!client || client.accountId !== account?.instagram_account_id) {
      log('delivery.unconfigured', { tenant_id, queue_id: row.id })
      return { skipped: true } as const
    }
    const claim = await claimAction(trx, row.message)
    if (!claim) {
      await ack(trx, 'outbox', row.id)
      return { skipped: true } as const
    }
    return { client, claim, id: row.id }
  })
  if (!job) return false
  if (job.skipped) return true
  const { client, claim, id } = job
  const result = await send(client, claim)
  const completed = await db.transaction().execute(async (trx) => {
    const run = await finishAction(trx, claim, result)
    await ack(trx, 'outbox', id)
    return run
  })
  const { tenant_id, execution_id, step_index, attempts } = claim
  log('delivery', {
    tenant_id,
    execution_id,
    step_index,
    attempts,
    queue_id: id,
    status: !completed
      ? 'stale'
      : 'resultId' in result
        ? 'accepted'
        : completed.status === 'failed'
          ? 'failed'
          : result.error,
  })
  return true
}

export async function drainTestTenant(db: Database, tenant_id: string): Promise<Response> {
  if (!z.guid().safeParse(tenant_id).success) return new Response(null, { status: 400 })
  const profile = await db
    .selectFrom('tenants')
    .select('tenant_id')
    .where('tenant_id', '=', tenant_id)
    .where('test', '=', true)
    .executeTakeFirst()
  if (!profile) return new Response(null, { status: 404 })
  await expireWaits(db, tenant_id)
  const end = Date.now() + 12_000
  while (Date.now() < end) {
    const input = await processInbox(db, tenant_id)
    const output = await processOutbox(db, () => undefined, tenant_id)
    if (!input && !output) break
  }
  const pending = await pendingJobs(db, tenant_id)
  return Response.json({ tenant_id, pending }, { status: pending ? 202 : 200 })
}

function credentials(raw?: string) {
  return z.record(z.string().min(1), z.string().min(1)).parse(JSON.parse(raw || '{}'))
}

export async function runJobs(db: Database, env: Settings, recover: boolean, request: typeof fetch = fetch) {
  const tokens = credentials(env.INSTAGRAM_TOKENS)
  if (recover) {
    await expireWaits(db)
    const history = { ...credentials(env.INSTAGRAM_HISTORY_TOKENS), ...tokens }
    for (const [account, token] of Object.entries(history)) {
      const results = await reconcileDeliveries(db, instagramGraph(account, token, request))
      for (const result of results) log('history', result)
    }
  }
  const clientFor: ClientFor = (account) =>
    Object.hasOwn(tokens, account) ? instagramGraph(account, tokens[account], request) : undefined
  // Bound work per invocation. Remaining messages stay durable for the next pass.
  const end = Date.now() + (recover ? 240_000 : 12_000)
  for (let i = 0; i < (recover ? 100 : 12) && Date.now() < end; i++) {
    const input = await processInbox(db)
    const output = await processOutbox(db, clientFor)
    if (!input && !output) break
  }
}
