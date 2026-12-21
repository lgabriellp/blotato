import { InputError, type Step, validateConfig } from '@bloatato/contracts'
import { advance } from '@bloatato/domain/execution'
import { type HistoryResult, type InstagramClient, type InstagramEvent, sendWindowMs } from '@bloatato/instagram'
import { type Generated, type NotNull, type Selectable, sql } from 'kysely'
import type { Audit, Database } from './database.ts'
import { readConfig } from './legacy.ts'
import { type InboxContext, publish } from './queue.ts'

const maxRetries = 3
const deadline = sql<Date>`statement_timestamp() + make_interval(days => reply_days)`
type Execution = Audit & {
  finished_at: Generated<Date | null>
  tenant_id: string
  id: string
  automation_id: string
  automation_revision: number | null
  reply_days: Generated<number>
  contact_id: string
  event_type: InstagramEvent['type']
  event_id: string
  last_comment_id: Generated<string | null>
  steps: Step[]
  step_index: number
  status: 'running' | 'waiting' | 'completed' | 'expired' | 'failed' | 'cancelled'
  expires_at: Date | null
}
type Run = Selectable<Execution>
type ActionRecord = Audit & {
  history_checked_at: Generated<Date | null>
  history_status: Generated<HistoryResult['status'] | 'unavailable' | null>
  retried_at: Generated<Date | null>
  attempted_at: Generated<Date | null>
  tenant_id: string
  execution_id: string
  step_index: number
  status: 'pending' | 'sending' | 'accepted' | 'unknown' | 'failed' | 'cancelled'
  attempts: number
  result_id: string | null
}
export type RuntimeTables = {
  dead_letters: ActionKey & Audit & { attempts: number; reason: string; resolved_at: Generated<Date | null> }
  executions: Execution
  actions: ActionRecord
  interactions: Audit &
    Pick<Run, 'tenant_id' | 'event_type' | 'event_id'> & {
      occurred_at: Date | null
      contact_id: Generated<string | null>
      denied_reason: Generated<'conversation_active' | 'start_limit' | null>
    }
}

export async function expireWaits(db: Database, tenant_id?: string, contact?: string) {
  let expired = db
    .updateTable('executions')
    .set({ status: 'expired', expires_at: null })
    .where('status', 'in', ['running', 'waiting'])
    .where('expires_at', '<=', sql<Date>`statement_timestamp()`)
  if (contact) expired = expired.where('contact_id', '=', contact)
  return (tenant_id ? expired.where('tenant_id', '=', tenant_id) : expired).executeTakeFirst()
}

// Only call after verifying ownership with Instagram. Profile edits never change the binding.
export async function linkInstagramAccount(db: Database, tenant_id: string, accountId: string) {
  const result = await db
    .updateTable('tenants')
    .set({ instagram_account_id: accountId })
    .where('tenant_id', '=', tenant_id)
    .where('test', '=', false)
    .where((eb) => eb.or([eb('instagram_account_id', 'is', null), eb('instagram_account_id', '=', accountId)]))
    .executeTakeFirst()
  if (!result.numUpdatedRows) throw new InputError('Profile is missing or already linked to another account.')
}

// Administrative changes take an exclusive profile lock. Routing shares it across followers.
export async function lockProfile(trx: Database, tenant_id: string) {
  const profile = await trx
    .selectFrom('tenants')
    .select('instagram_account_id')
    .where('tenant_id', '=', tenant_id)
    .forUpdate()
    .executeTakeFirst()
  await expireWaits(trx, tenant_id)
  return profile?.instagram_account_id
}

async function lockFollower(trx: Database, tenant_id: string, contact: string) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`${tenant_id}:${contact}`},0))`.execute(trx)
  await expireWaits(trx, tenant_id, contact)
}
async function lockAction(trx: Database, key: ActionKey) {
  const profile = await trx
    .selectFrom('tenants')
    .select('instagram_account_id')
    .where('tenant_id', '=', key.tenant_id)
    .forShare()
    .executeTakeFirst()
  const owner = await trx
    .selectFrom('executions')
    .select('contact_id')
    .where('tenant_id', '=', key.tenant_id)
    .where('id', '=', key.execution_id)
    .executeTakeFirst()
  if (!owner) return
  await lockFollower(trx, key.tenant_id, owner.contact_id)
  return profile?.instagram_account_id
}

// Queue consumers commit the acknowledgement in the same transaction as the transition.
function atomic<T>(db: Database, work: (trx: Database) => Promise<T>) {
  return db.isTransaction ? work(db) : db.transaction().execute(work)
}

async function enqueue(db: Database, run: Run) {
  await db
    .insertInto('actions')
    .values({
      tenant_id: run.tenant_id,
      execution_id: run.id,
      step_index: run.step_index,
      status: 'pending',
      attempts: 0,
      result_id: null,
    })
    .execute()
  await publish(db, 'outbox', {
    tenant_id: run.tenant_id,
    execution_id: run.id,
    step_index: run.step_index,
    attempts: 0,
  })
}

function conversation(db: Database, tenant: string, contact: string) {
  return db
    .selectFrom('executions')
    .selectAll()
    .where('tenant_id', '=', tenant)
    .where('contact_id', '=', contact)
    .where('finished_at', 'is', null)
}

async function move(
  db: Database,
  run: Run,
  step_index: number,
  options: { recovered?: boolean; commentId?: string } = {},
) {
  const next = run.steps[step_index]
  const updated = await db
    .updateTable('executions')
    .set({
      step_index,
      last_comment_id: options.commentId,
      status: !next ? 'completed' : next.kind === 'trigger' ? 'waiting' : 'running',
      expires_at: next?.kind === 'trigger' ? (options.recovered ? (run.expires_at ?? deadline) : deadline) : null,
    })
    .where('tenant_id', '=', run.tenant_id)
    .where('id', '=', run.id)
    .where('status', '=', run.status)
    .where('step_index', '=', run.step_index)
    .returningAll()
    .executeTakeFirstOrThrow()
  if (next?.kind === 'action') await enqueue(db, updated)
  return updated
}

export async function receiveEvent(db: Database, event: InstagramEvent, queued?: InboxContext): Promise<Run[]> {
  if (
    event.type === 'dm.received' &&
    (!Number.isSafeInteger(event.occurredAt) ||
      event.occurredAt <= 0 ||
      (event.replyTo !== undefined && (typeof event.replyTo !== 'string' || !/^\S+$/.test(event.replyTo))))
  ) {
    throw new InputError('Invalid DM timestamp or reply reference.')
  }
  return atomic(db, async (trx) => {
    const profile = await trx
      .selectFrom('tenants')
      .select('tenant_id')
      .where('instagram_account_id', '=', event.accountId)
      .forShare()
      .executeTakeFirst()
    if (queued && queued.tenant_id !== profile?.tenant_id) return []
    if (!profile) throw new InputError('Instagram account is not linked to a profile.')
    const { tenant_id } = profile
    await lockFollower(trx, tenant_id, event.contactId)
    const key = { tenant_id, event_type: event.type, event_id: event.eventId }
    const inserted = await trx
      .insertInto('interactions')
      .values({
        ...key,
        contact_id: event.contactId,
        occurred_at: event.occurredAt === null ? null : new Date(event.occurredAt),
      })
      .onConflict((c) => c.doNothing())
      .returning('event_id')
      .executeTakeFirst()
    if (!inserted && !queued?.prompt) return []

    async function deny(reason: 'conversation_active' | 'start_limit'): Promise<Run[]> {
      await trx
        .updateTable('interactions')
        .set({ denied_reason: reason })
        .where('tenant_id', '=', tenant_id)
        .where('event_type', '=', event.type)
        .where('event_id', '=', event.eventId)
        .execute()
      return []
    }

    const current = await conversation(trx, tenant_id, event.contactId).executeTakeFirst()
    if (queued?.active_id && queued.active_id !== current?.id) return deny('conversation_active')
    if (
      queued?.prompt &&
      (current?.id !== queued.prompt.execution_id ||
        current.step_index !== (current.status === 'running' ? queued.prompt.step_index : queued.prompt.step_index + 1))
    )
      return []
    if (current) {
      const sending = current.status === 'running'
      const promptIndex = sending ? current.step_index : current.step_index - 1
      if (!current.expires_at || current.steps[promptIndex + 1]?.type !== event.type) return deny('conversation_active')
      const replyTo = event.type === 'dm.received' ? event.replyTo : undefined
      if (replyTo && current.steps[promptIndex].type !== 'dm.send') return []
      const prompt = await trx
        .selectFrom('actions')
        .select(['result_id', 'attempted_at', 'retried_at'])
        .where('tenant_id', '=', tenant_id)
        .where('execution_id', '=', current.id)
        .where('step_index', '=', promptIndex)
        .executeTakeFirst()
      const sent = prompt?.retried_at ?? prompt?.attempted_at
      if (sent && event.occurredAt !== null && event.occurredAt < sent.getTime()) return []
      // A queued reply can only resume this prompt, even if the conversation ends before redelivery.
      if (queued && (sending || (replyTo && !prompt?.result_id))) {
        await publish(
          trx,
          'inbox',
          {
            tenant_id,
            event,
            prompt: { execution_id: current.id, step_index: promptIndex },
          },
          sending ? 2 : 60,
        )
        return []
      }
      if (sending) throw new Error('Prompt delivery is unresolved. Defer this event.')
      if (replyTo) {
        if (!prompt?.result_id) throw new Error('Missing legacy prompt receipt. Defer this event for reconciliation.')
        if (replyTo !== prompt.result_id) return []
      }
      if (!replyTo && !sent && event.occurredAt !== null && event.occurredAt < current.updated_at.getTime()) return []
      const step_index = advance(current.steps, current.step_index, event)
      if (step_index === current.step_index) return []
      return [
        await move(trx, current, step_index, {
          commentId: event.type === 'comment.received' ? event.eventId : undefined,
        }),
      ]
    }

    if (
      event.type === 'dm.received' &&
      event.replyTo &&
      (await trx
        .selectFrom('actions')
        .select('execution_id')
        .where('tenant_id', '=', tenant_id)
        .where('result_id', '=', event.replyTo)
        .executeTakeFirst())
    )
      return []

    const enabled = await trx
      .selectFrom('automations')
      .select(['id', 'active_revision', 'active_config'])
      .where('tenant_id', '=', tenant_id)
      .where('active_config', 'is not', null)
      .$narrowType<{ active_config: NotNull }>()
      .orderBy('enabled_at')
      .orderBy('created_at')
      .orderBy('id')
      .execute()
    for (const item of enabled) {
      const config = readConfig(item.active_config)
      if (config.repair) continue
      const { steps, maxStarts, replyDays } = validateConfig(config)
      const step_index = advance(steps, 0, event)
      if (!step_index) continue
      // Holding the follower lock makes this check and the new start atomic across revisions.
      if (maxStarts !== null) {
        const starts = await trx
          .selectFrom('executions')
          .select((eb) => eb.fn.countAll().as('total'))
          .where('tenant_id', '=', tenant_id)
          .where('contact_id', '=', event.contactId)
          .where('automation_id', '=', item.id)
          .executeTakeFirstOrThrow()
        if (Number(starts.total) >= maxStarts) return deny('start_limit')
      }
      const run = await trx
        .insertInto('executions')
        .values({
          ...key,
          id: crypto.randomUUID(),
          automation_id: item.id,
          automation_revision: item.active_revision,
          contact_id: event.contactId,
          steps: sql<Step[]>`${JSON.stringify(steps)}::jsonb`,
          reply_days: replyDays,
          step_index,
          status: 'running',
          expires_at: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      await enqueue(trx, run)
      return [run]
    }
    return []
  })
}

type ActionKey = Pick<ActionRecord, 'tenant_id' | 'execution_id' | 'step_index'>

// Only a verified delivery record can establish which prompt an old reply belongs to.
export async function restorePromptReceipt(db: Database, key: ActionKey, result_id: string) {
  return atomic(db, async (trx) => {
    const accountId = await lockAction(trx, key)
    const run = await trx
      .selectFrom('executions')
      .select('steps')
      .where('tenant_id', '=', key.tenant_id)
      .where('id', '=', key.execution_id)
      .where('step_index', '=', key.step_index + 1)
      .where('status', '=', 'waiting')
      .executeTakeFirst()
    if (!run || !accountId || run.steps[key.step_index]?.type !== 'dm.send' || !result_id.trim()) {
      throw new InputError('No matching prompt awaiting a receipt.')
    }
    await trx
      .insertInto('actions')
      .values({
        tenant_id: key.tenant_id,
        execution_id: key.execution_id,
        step_index: key.step_index,
        status: 'accepted',
        result_id,
        attempts: 1,
      })
      .execute()
  })
}

function pendingRun(db: Database, key: ActionKey) {
  return db
    .selectFrom('executions')
    .selectAll()
    .where('tenant_id', '=', key.tenant_id)
    .where('id', '=', key.execution_id)
    .where('step_index', '=', key.step_index)
    .where('status', '=', 'running')
    .executeTakeFirst()
}

export async function claimAction(db: Database, key: ActionKey & { attempts?: number }) {
  return atomic(db, async (trx) => {
    const accountId = await lockAction(trx, key)
    const run = await pendingRun(trx, key)
    if (!run || !accountId) return
    const step = run.steps[run.step_index]
    if (step.kind !== 'action') return
    const prompt = run.steps[run.step_index + 1]?.kind === 'trigger'
    const claimed = await trx
      .updateTable('actions')
      .set({
        status: 'sending',
        attempts: sql`attempts + 1`,
        attempted_at: sql`case when attempts = 0 then statement_timestamp() else attempted_at end`,
        retried_at: sql`case when attempts > 0 then statement_timestamp() end`,
      })
      .where('tenant_id', '=', run.tenant_id)
      .where('execution_id', '=', run.id)
      .where('step_index', '=', run.step_index)
      .where('status', '=', 'pending')
      .where('attempts', '<=', maxRetries)
      .$if(key.attempts !== undefined, (q) => q.where('attempts', '=', key.attempts ?? 0))
      .returningAll()
      .executeTakeFirst()
    if (!claimed) return
    if (prompt)
      await trx
        .updateTable('executions')
        .set({ expires_at: deadline })
        .where('tenant_id', '=', run.tenant_id)
        .where('id', '=', run.id)
        .execute()
    const trigger = run.steps.slice(0, run.step_index).findLast((s) => s.kind === 'trigger')
    const useComment = step.type === 'comment.send' || trigger?.type === 'comment.received'
    return {
      ...claimed,
      accountId,
      step,
      recipient: useComment ? { comment_id: run.last_comment_id ?? run.event_id } : { id: run.contact_id },
    }
  })
}

export type Result = { resultId: string } | { error: 'transient' | 'permanent' | 'unknown' }

export async function finishAction(db: Database, claim: ActionKey & { attempts: number }, result: Result) {
  return atomic(db, async (trx) => {
    await lockAction(trx, claim)
    const run = await pendingRun(trx, claim)
    if (!run) return
    const step = run.steps[run.step_index]
    if (step.kind !== 'action') return
    const result_id = 'resultId' in result && result.resultId.trim() ? result.resultId : null
    const error = 'error' in result ? result.error : 'unknown'
    const status = result_id
      ? 'accepted'
      : error === 'unknown'
        ? 'unknown'
        : error === 'transient' && claim.attempts <= maxRetries
          ? 'pending'
          : 'failed'
    const updated = await trx
      .updateTable('actions')
      .set({ status, result_id })
      .where('tenant_id', '=', run.tenant_id)
      .where('execution_id', '=', run.id)
      .where('step_index', '=', run.step_index)
      .where('status', '=', 'sending')
      .where('attempts', '=', claim.attempts)
      .returning('status')
      .executeTakeFirst()
    if (!updated) return
    if (result_id) return move(trx, run, advance(run.steps, run.step_index, { type: step.type, resultId: result_id }))
    if (status === 'unknown') return run
    const { tenant_id, execution_id, step_index, attempts } = claim
    const action = { tenant_id, execution_id, step_index, attempts }
    if (status === 'pending') {
      const base = 2 ** attempts
      await publish(trx, 'outbox', action, base + Math.floor(Math.random() * base))
    }
    if (status === 'failed' && error === 'transient') {
      await trx
        .insertInto('dead_letters')
        .values({ ...action, reason: 'transient_retries_exhausted' })
        .execute()
    }
    return trx
      .updateTable('executions')
      .set({ status: status === 'failed' ? 'failed' : 'running', expires_at: null })
      .where('tenant_id', '=', run.tenant_id)
      .where('id', '=', run.id)
      .returningAll()
      .executeTakeFirstOrThrow()
  })
}

type HistoryClient = Pick<InstagramClient, 'accountId' | 'lookupDelivery'>
type Observation = HistoryResult | { status: 'unavailable' }

// Only read Instagram outside transactions. Two workers can look, but only one may commit the result.
export async function reconcileDeliveries(db: Database, client: HistoryClient) {
  const profile = await db
    .selectFrom('tenants')
    .select('tenant_id')
    .where('instagram_account_id', '=', client.accountId)
    .where('test', '=', false)
    .executeTakeFirst()
  if (!profile) return []
  const { tenant_id } = profile
  await expireWaits(db, tenant_id)
  const candidates = await db
    .selectFrom('actions as a')
    .innerJoin('executions as e', (join) =>
      join
        .onRef('e.tenant_id', '=', 'a.tenant_id')
        .onRef('e.id', '=', 'a.execution_id')
        .onRef('e.step_index', '=', 'a.step_index'),
    )
    .selectAll('a')
    .select(['e.contact_id', 'e.event_id', 'e.last_comment_id', 'e.steps'])
    .where('a.tenant_id', '=', tenant_id)
    .where('e.status', '=', 'running')
    .where('a.status', 'in', ['sending', 'unknown'])
    .where(sql<boolean>`coalesce(a.retried_at,a.attempted_at,a.created_at)
      <= statement_timestamp() - ${sendWindowMs} * interval '1 millisecond'`)
    .where(
      sql<boolean>`(a.history_checked_at is null or a.history_checked_at < statement_timestamp() - interval '5 minutes')`,
    )
    .orderBy(sql`a.history_checked_at asc nulls first`)
    .orderBy('a.created_at')
    .limit(20)
    .execute()

  const outcomes = []
  for (const candidate of candidates) {
    const { execution_id, step_index, attempts } = candidate
    const step = candidate.steps[step_index]
    if (step.kind !== 'action') continue
    const attemptedAt = candidate.retried_at ?? candidate.attempted_at
    let observation: Observation = { status: 'incomplete' }
    if (attemptedAt) {
      try {
        observation = await client.lookupDelivery(
          step.type === 'comment.send'
            ? {
                type: step.type,
                text: step.text,
                commentId: candidate.last_comment_id ?? candidate.event_id,
                attemptedAt,
              }
            : { type: step.type, text: step.text, contactId: candidate.contact_id, attemptedAt },
        )
      } catch {
        observation = { status: 'unavailable' }
      }
    }

    const status = await db.transaction().execute(async (trx) => {
      if ((await lockAction(trx, candidate)) !== client.accountId) return
      const run = await pendingRun(trx, candidate)
      if (!run) return
      let result = observation
      if (result.status === 'matched') {
        const used = await trx
          .selectFrom('actions')
          .select('execution_id')
          .where('tenant_id', '=', tenant_id)
          .where('result_id', '=', result.resultId)
          .executeTakeFirst()
        if (used) result = { status: 'ambiguous' }
      }
      const updated = await trx
        .updateTable('actions')
        .set({
          status: result.status === 'matched' ? 'accepted' : 'unknown',
          result_id: result.status === 'matched' ? result.resultId : null,
          history_checked_at: sql`statement_timestamp()`,
          history_status: result.status,
        })
        .where('tenant_id', '=', tenant_id)
        .where('execution_id', '=', execution_id)
        .where('step_index', '=', step_index)
        .where('attempts', '=', attempts)
        .where('status', '=', candidate.status)
        .where(
          sql<boolean>`date_trunc('milliseconds',history_checked_at) is not distinct from ${candidate.history_checked_at}::timestamptz`,
        )
        .returning('status')
        .executeTakeFirst()
      if (!updated) return
      if (result.status === 'matched') await move(trx, run, step_index + 1, { recovered: true })
      return result.status
    })
    if (status) outcomes.push({ tenant_id, execution_id, step_index, status })
    if (observation.status === 'unavailable') break
  }
  return outcomes
}
