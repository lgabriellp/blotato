import { InputError, type Step, validateConfig } from '@bloatato/contracts'
import { advance } from '@bloatato/domain/execution'
import { type HistoryResult, type InstagramEvent, sendWindowMs } from '@bloatato/instagram'
import { type Generated, Transaction as KyselyTransaction, type NotNull, type Selectable, sql } from 'kysely'
import type { Audit, Database, Transaction } from './database.ts'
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

export async function expireWaits(db: Database, tenant_id?: string, contact?: string, trx?: Transaction) {
  let expired = (trx ?? db)
    .updateTable('executions')
    .set({ status: 'expired', expires_at: null })
    .where('status', 'in', ['running', 'waiting'])
    .where('expires_at', '<=', sql<Date>`statement_timestamp()`)
  if (contact) expired = expired.where('contact_id', '=', contact)
  if (tenant_id) expired = expired.where('tenant_id', '=', tenant_id)
  return expired.executeTakeFirst()
}

export function deliveryProfile(db: Database, tenant_id: string, trx?: Transaction) {
  return (trx ?? db)
    .selectFrom('tenants')
    .select(['instagram_account_id', 'test'])
    .where('tenant_id', '=', tenant_id)
    .executeTakeFirst()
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
export async function lockProfile(db: Database, tenant_id: string, trx?: Transaction) {
  const profile = await (trx ?? db)
    .selectFrom('tenants')
    .select('instagram_account_id')
    .where('tenant_id', '=', tenant_id)
    .forUpdate()
    .executeTakeFirst()
  await expireWaits(db, tenant_id, undefined, trx)
  return profile?.instagram_account_id
}

async function lockFollower(db: Database, tenant_id: string, contact: string, trx?: Transaction) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`${tenant_id}:${contact}`},0))`.execute(trx ?? db)
  await expireWaits(db, tenant_id, contact, trx)
}
async function lockAction(db: Database, key: ActionKey, trx?: Transaction) {
  const profile = await (trx ?? db)
    .selectFrom('tenants')
    .select('instagram_account_id')
    .where('tenant_id', '=', key.tenant_id)
    .forShare()
    .executeTakeFirst()
  const owner = await (trx ?? db)
    .selectFrom('executions')
    .select('contact_id')
    .where('tenant_id', '=', key.tenant_id)
    .where('id', '=', key.execution_id)
    .executeTakeFirst()
  if (!owner) return
  await lockFollower(db, key.tenant_id, owner.contact_id, trx)
  return profile?.instagram_account_id
}

// Queue consumers commit the acknowledgement in the same transaction as the transition.
export function atomic<T>(db: Database, work: (trx: Transaction) => Promise<T>, trx?: Transaction) {
  const connection = trx ?? db
  if (connection instanceof KyselyTransaction) return work(connection)
  return connection.transaction().execute(work)
}

async function enqueue(db: Database, run: Run, trx?: Transaction) {
  await (trx ?? db)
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
  await publish(
    db,
    'outbox',
    {
      tenant_id: run.tenant_id,
      execution_id: run.id,
      step_index: run.step_index,
      attempts: 0,
    },
    0,
    trx,
  )
}

function conversation(db: Database, tenant: string, contact: string, trx?: Transaction) {
  return (trx ?? db)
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
  trx?: Transaction,
) {
  const next = run.steps[step_index]
  function nextState() {
    if (!next) return { status: 'completed', expires_at: null } as const
    if (next.kind === 'action') return { status: 'running', expires_at: null } as const
    if (options.recovered && run.expires_at) return { status: 'waiting', expires_at: run.expires_at } as const
    return { status: 'waiting', expires_at: deadline } as const
  }
  const updated = await (trx ?? db)
    .updateTable('executions')
    .set({
      step_index,
      last_comment_id: options.commentId,
      ...nextState(),
    })
    .where('tenant_id', '=', run.tenant_id)
    .where('id', '=', run.id)
    .where('status', '=', run.status)
    .where('step_index', '=', run.step_index)
    .returningAll()
    .executeTakeFirstOrThrow()
  if (next?.kind === 'action') await enqueue(db, updated, trx)
  return updated
}

function eventTime(event: InstagramEvent) {
  if (event.occurredAt === null) return null
  return new Date(event.occurredAt)
}

function replyPrompt(run: Run) {
  if (run.status === 'running') return { sending: true, promptIndex: run.step_index, delay: 2 }
  return { sending: false, promptIndex: run.step_index - 1, delay: 60 }
}

function replyContext(event: InstagramEvent) {
  if (event.type === 'comment.received') return { commentId: event.eventId }
  return {}
}

export async function receiveEvent(
  db: Database,
  event: InstagramEvent,
  queued?: InboxContext,
  transaction?: Transaction,
): Promise<Run[]> {
  if (
    event.type === 'dm.received' &&
    (!Number.isSafeInteger(event.occurredAt) ||
      event.occurredAt <= 0 ||
      (event.replyTo !== undefined && (typeof event.replyTo !== 'string' || !/^\S+$/.test(event.replyTo))))
  ) {
    throw new InputError('Invalid DM timestamp or reply reference.')
  }
  return atomic(
    db,
    async (trx) => {
      const profile = await trx
        .selectFrom('tenants')
        .select('tenant_id')
        .where('instagram_account_id', '=', event.accountId)
        .forShare()
        .executeTakeFirst()
      if (queued && queued.tenant_id !== profile?.tenant_id) return []
      if (!profile) throw new InputError('Instagram account is not linked to a profile.')
      const { tenant_id } = profile
      await lockFollower(db, tenant_id, event.contactId, trx)
      const key = { tenant_id, event_type: event.type, event_id: event.eventId }
      const inserted = await trx
        .insertInto('interactions')
        .values({
          ...key,
          contact_id: event.contactId,
          occurred_at: eventTime(event),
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

      const current = await conversation(db, tenant_id, event.contactId, trx).executeTakeFirst()
      if (queued?.active_id && queued.active_id !== current?.id) return deny('conversation_active')
      if (queued?.prompt && current?.id !== queued.prompt.execution_id) return []
      if (current) {
        const { sending, promptIndex, delay } = replyPrompt(current)
        if (queued?.prompt && promptIndex !== queued.prompt.step_index) return []
        if (!current.expires_at || current.steps[promptIndex + 1]?.type !== event.type)
          return deny('conversation_active')
        const replyTo = event.type === 'dm.received' && event.replyTo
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
            db,
            'inbox',
            {
              tenant_id,
              event,
              prompt: { execution_id: current.id, step_index: promptIndex },
            },
            delay,
            trx,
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
        return [await move(db, current, step_index, replyContext(event), trx)]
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
        await enqueue(db, run, trx)
        return [run]
      }
      return []
    },
    transaction,
  )
}

type ActionKey = Pick<ActionRecord, 'tenant_id' | 'execution_id' | 'step_index'>

// Only a verified delivery record can establish which prompt an old reply belongs to.
export async function restorePromptReceipt(db: Database, key: ActionKey, result_id: string) {
  return atomic(db, async (trx) => {
    const accountId = await lockAction(db, key, trx)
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

function pendingRun(db: Database, key: ActionKey, trx?: Transaction) {
  return (trx ?? db)
    .selectFrom('executions')
    .selectAll()
    .where('tenant_id', '=', key.tenant_id)
    .where('id', '=', key.execution_id)
    .where('step_index', '=', key.step_index)
    .where('status', '=', 'running')
    .executeTakeFirst()
}

export async function claimAction(db: Database, key: ActionKey & { attempts?: number }, transaction?: Transaction) {
  return atomic(
    db,
    async (trx) => {
      const accountId = await lockAction(db, key, trx)
      const run = await pendingRun(db, key, trx)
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
      const claim = { ...claimed, accountId, step }
      if (step.type === 'comment.send' || trigger?.type === 'comment.received')
        return { ...claim, recipient: { comment_id: run.last_comment_id ?? run.event_id } }
      return { ...claim, recipient: { id: run.contact_id } }
    },
    transaction,
  )
}

export type Result = { resultId: string } | { error: 'transient' | 'permanent' | 'unknown' }

function deliveryResult(result: Result, attempts: number) {
  if ('resultId' in result && result.resultId.trim()) return { status: 'accepted', result_id: result.resultId } as const
  if (!('error' in result) || result.error === 'unknown') return { status: 'unknown', result_id: null } as const
  if (result.error === 'transient' && attempts <= maxRetries) return { status: 'pending', result_id: null } as const
  return { status: 'failed', result_id: null } as const
}

function executionStatus(status: ActionRecord['status']) {
  if (status === 'failed') return 'failed'
  return 'running'
}

export async function finishAction(
  db: Database,
  claim: ActionKey & { attempts: number },
  result: Result,
  transaction?: Transaction,
) {
  return atomic(
    db,
    async (trx) => {
      await lockAction(db, claim, trx)
      const run = await pendingRun(db, claim, trx)
      if (!run) return
      const step = run.steps[run.step_index]
      if (step.kind !== 'action') return
      const { status, result_id } = deliveryResult(result, claim.attempts)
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
      if (result_id)
        return move(db, run, advance(run.steps, run.step_index, { type: step.type, resultId: result_id }), {}, trx)
      if (status === 'unknown') return run
      const { tenant_id, execution_id, step_index, attempts } = claim
      const action = { tenant_id, execution_id, step_index, attempts }
      if (status === 'pending') {
        const base = 2 ** attempts
        await publish(db, 'outbox', action, base + Math.floor(Math.random() * base), trx)
      }
      if (status === 'failed' && 'error' in result && result.error === 'transient') {
        await trx
          .insertInto('dead_letters')
          .values({ ...action, reason: 'transient_retries_exhausted' })
          .execute()
      }
      return trx
        .updateTable('executions')
        .set({ status: executionStatus(status), expires_at: null })
        .where('tenant_id', '=', run.tenant_id)
        .where('id', '=', run.id)
        .returningAll()
        .executeTakeFirstOrThrow()
    },
    transaction,
  )
}

export async function deliveryCandidates(db: Database, accountId: string) {
  const profile = await db
    .selectFrom('tenants')
    .select('tenant_id')
    .where('instagram_account_id', '=', accountId)
    .where('test', '=', false)
    .executeTakeFirst()
  if (!profile) return []
  const { tenant_id } = profile
  await expireWaits(db, tenant_id)
  return db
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
}

export async function recordDeliveryHistory(
  db: Database,
  accountId: string,
  candidate: Awaited<ReturnType<typeof deliveryCandidates>>[number],
  observation: HistoryResult | { status: 'unavailable' },
) {
  const { tenant_id, execution_id, step_index, attempts } = candidate
  return db.transaction().execute(async (trx) => {
    if ((await lockAction(db, candidate, trx)) !== accountId) return
    const run = await pendingRun(db, candidate, trx)
    if (!run) return
    async function historyUpdate() {
      const unresolved = { status: 'unknown', result_id: null } as const
      if (observation.status !== 'matched') return { ...unresolved, history_status: observation.status }
      const used = await trx
        .selectFrom('actions')
        .select('execution_id')
        .where('tenant_id', '=', tenant_id)
        .where('result_id', '=', observation.resultId)
        .executeTakeFirst()
      if (used) return { ...unresolved, history_status: 'ambiguous' } as const
      return { status: 'accepted', result_id: observation.resultId, history_status: 'matched' } as const
    }
    const result = await historyUpdate()
    const updated = await trx
      .updateTable('actions')
      .set({
        ...result,
        history_checked_at: sql`statement_timestamp()`,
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
    if (result.history_status === 'matched') await move(db, run, step_index + 1, { recovered: true }, trx)
    return result.history_status
  })
}
