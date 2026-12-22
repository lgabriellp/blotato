import { InputError, type Step, validateConfig } from '@bloatato/contracts'
import { advance } from '@bloatato/domain/conversation'
import { type HistoryResult, type InstagramEvent, sendWindowMs } from '@bloatato/instagram'
import { type Generated, type NotNull, type Selectable, sql } from 'kysely'
import type { Audit, Database, Transaction } from './database.ts'
import { readConfig } from './legacy.ts'
import { type InboxContext, publish } from './queue.ts'
import { sandboxTenant } from './sandbox.ts'
import { atomic } from './transaction.ts'

export { atomic } from './transaction.ts'

const maxRetries = 3
const deadline = sql<Date>`statement_timestamp() + make_interval(days => reply_days)`
type Conversation = Audit & {
  finished_at: Generated<Date | null>
  tenant_id: string
  id: string
  automation_id: string
  sandbox_session_id: Generated<string | null>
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
type Run = Selectable<Conversation>
type ActionRecord = Audit & {
  history_checked_at: Generated<Date | null>
  history_status: Generated<HistoryResult['status'] | 'unavailable' | null>
  retried_at: Generated<Date | null>
  attempted_at: Generated<Date | null>
  tenant_id: string
  conversation_id: string
  step_index: number
  status: 'pending' | 'sending' | 'accepted' | 'unknown' | 'failed' | 'cancelled'
  attempts: number
  result_id: string | null
}
type Outcome = 'matched' | 'unmatched' | 'denied' | 'deferred' | 'ignored'
type Denial = 'conversation_active' | 'conversation_limit'
export type RuntimeTables = {
  dead_letters: ActionKey & Audit & { attempts: number; reason: string; resolved_at: Generated<Date | null> }
  conversations: Conversation
  actions: ActionRecord
  interactions: Audit &
    Pick<Run, 'tenant_id' | 'event_type' | 'event_id'> & {
      occurred_at: Date | null
      contact_id: Generated<string | null>
      conversation_id: Generated<string | null>
      step_index: Generated<number | null>
      outcome: Generated<Outcome | null>
      denied_reason: Generated<Denial | null>
    }
}

export async function expireWaits(db: Database, tenant_id?: string, contact?: string, trx?: Transaction) {
  let expired = (trx ?? db)
    .updateTable('conversations')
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

// Administrative changes take an exclusive profile lock. Routing shares it across contacts.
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

async function lockContact(db: Database, tenant_id: string, contact: string, trx?: Transaction) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`${tenant_id}:${contact}`},0))`.execute(trx ?? db)
  await expireWaits(db, tenant_id, contact, trx)
}
function actionOwner(db: Database, key: ActionKey, trx?: Transaction) {
  return (trx ?? db)
    .selectFrom('conversations')
    .select('contact_id')
    .where('tenant_id', '=', key.tenant_id)
    .where('id', '=', key.conversation_id)
    .executeTakeFirst()
}

async function lockAction(db: Database, key: ActionKey, trx?: Transaction) {
  const profile = await (trx ?? db)
    .selectFrom('tenants')
    .select('instagram_account_id')
    .where('tenant_id', '=', key.tenant_id)
    .forShare()
    .executeTakeFirst()
  const owner = await actionOwner(db, key, trx)
  if (!owner) return
  await lockContact(db, key.tenant_id, owner.contact_id, trx)
  return profile?.instagram_account_id
}

async function enqueue(db: Database, run: Run, trx?: Transaction) {
  await (trx ?? db)
    .insertInto('actions')
    .values({
      tenant_id: run.tenant_id,
      conversation_id: run.id,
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
      conversation_id: run.id,
      step_index: run.step_index,
      attempts: 0,
    },
    0,
    trx,
  )
}

function conversation(db: Database, tenant: string, contact: string, trx?: Transaction) {
  return (
    (trx ?? db)
      .selectFrom('conversations')
      .selectAll()
      .where('tenant_id', '=', tenant)
      .where('contact_id', '=', contact)
      // A sandbox session owns at most one conversation, even after it expires.
      .$if(tenant === sandboxTenant, (q) => q.where('sandbox_session_id', '=', contact))
      .$if(tenant !== sandboxTenant, (q) => q.where('finished_at', 'is', null))
      .executeTakeFirst()
  )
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
    .updateTable('conversations')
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

type InteractionKey = Pick<Run, 'tenant_id' | 'event_type' | 'event_id'>

function lockLinkedProfile(db: Database, accountId: string, trx?: Transaction) {
  return (trx ?? db)
    .selectFrom('tenants')
    .select('tenant_id')
    .where('instagram_account_id', '=', accountId)
    .forShare()
    .executeTakeFirst()
}

function insertInteraction(db: Database, key: InteractionKey, event: InstagramEvent, trx?: Transaction) {
  return (trx ?? db)
    .insertInto('interactions')
    .values({
      ...key,
      contact_id: event.contactId,
      occurred_at: eventTime(event),
    })
    .onConflict((c) => c.doNothing())
    .returning('event_id')
    .executeTakeFirst()
}

function deferredInteraction(
  db: Database,
  tenant_id: string,
  event: InstagramEvent,
  prompt: NonNullable<InboxContext['prompt']>,
  trx?: Transaction,
) {
  return (trx ?? db)
    .selectFrom('interactions')
    .select('event_id')
    .where('tenant_id', '=', tenant_id)
    .where('event_type', '=', event.type)
    .where('event_id', '=', event.eventId)
    .where('contact_id', '=', event.contactId)
    .where('outcome', '=', 'deferred')
    .where('conversation_id', '=', prompt.conversation_id)
    .where('step_index', '=', prompt.step_index + 1)
    .executeTakeFirst()
}

function updateInteraction(
  db: Database,
  key: InteractionKey,
  result: { outcome: Outcome; step_index?: number; conversation_id?: string; denied_reason?: Denial },
  trx?: Transaction,
) {
  return (trx ?? db)
    .updateTable('interactions')
    .set(result)
    .where('tenant_id', '=', key.tenant_id)
    .where('event_type', '=', key.event_type)
    .where('event_id', '=', key.event_id)
    .execute()
}

function findPrompt(db: Database, current: Run, promptIndex: number, trx?: Transaction) {
  return (trx ?? db)
    .selectFrom('actions')
    .select(['result_id', 'attempted_at', 'retried_at'])
    .where('tenant_id', '=', current.tenant_id)
    .where('conversation_id', '=', current.id)
    .where('step_index', '=', promptIndex)
    .executeTakeFirst()
}

function receiptOwner(db: Database, tenant_id: string, resultId: string, trx?: Transaction) {
  return (trx ?? db)
    .selectFrom('actions')
    .select('conversation_id')
    .where('tenant_id', '=', tenant_id)
    .where('result_id', '=', resultId)
    .executeTakeFirst()
}

// Different contacts can race to claim the same receipt during delivery and reconciliation.
async function receiptInUse(db: Database, tenant: string, id: string, trx?: Transaction) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`receipt:${tenant}:${id}`},0))`.execute(trx ?? db)
  return receiptOwner(db, tenant, id, trx)
}

function enabledAutomations(db: Database, tenant_id: string, contactId: string, trx?: Transaction) {
  return (trx ?? db)
    .selectFrom('automations')
    .select(['id', 'active_revision', 'active_config'])
    .$if(tenant_id === sandboxTenant, (q) => q.where('id', '=', contactId))
    .where('tenant_id', '=', tenant_id)
    .where('active_config', 'is not', null)
    .$narrowType<{ active_config: NotNull }>()
    .orderBy('enabled_at')
    .orderBy('created_at')
    .orderBy('id')
    .execute()
}

function conversationCount(
  db: Database,
  tenant_id: string,
  contactId: string,
  automationId: string,
  trx?: Transaction,
) {
  return (trx ?? db)
    .selectFrom('conversations')
    .select((eb) => eb.fn.countAll().as('total'))
    .where('tenant_id', '=', tenant_id)
    .where('contact_id', '=', contactId)
    .where('automation_id', '=', automationId)
    .executeTakeFirstOrThrow()
}

function insertConversation(
  db: Database,
  key: InteractionKey,
  contactId: string,
  opening: NonNullable<ReturnType<typeof matchOpening>>,
  trx?: Transaction,
) {
  const { item, steps, replyDays, step_index } = opening
  let sandboxSession: string | null = null
  if (key.tenant_id === sandboxTenant) sandboxSession = item.id
  return (trx ?? db)
    .insertInto('conversations')
    .values({
      ...key,
      id: crypto.randomUUID(),
      sandbox_session_id: sandboxSession,
      automation_id: item.id,
      automation_revision: item.active_revision,
      contact_id: contactId,
      steps: sql<Step[]>`${JSON.stringify(steps)}::jsonb`,
      reply_days: replyDays,
      step_index,
      status: 'running',
      expires_at: null,
    })
    .returningAll()
    .executeTakeFirstOrThrow()
}

type EnabledAutomation = Awaited<ReturnType<typeof enabledAutomations>>[number]

function matchOpening(enabled: EnabledAutomation[], event: InstagramEvent) {
  for (const item of enabled) {
    const config = readConfig(item.active_config)
    if (config.repair) continue
    const { steps, maxConversationsPerPerson, replyDays } = validateConfig(config)
    const step_index = advance(steps, 0, event)
    if (!step_index) continue
    return { item, steps, maxConversationsPerPerson, replyDays, step_index }
  }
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
      const profile = await lockLinkedProfile(db, event.accountId, trx)
      if (queued && queued.tenant_id !== profile?.tenant_id) return []
      if (!profile) throw new InputError('Instagram account is not linked to a profile.')
      const { tenant_id } = profile
      await lockContact(db, tenant_id, event.contactId, trx)
      const key = { tenant_id, event_type: event.type, event_id: event.eventId }
      const inserted = await insertInteraction(db, key, event, trx)
      if (!inserted) {
        if (!queued?.prompt) return []
        const pending = await deferredInteraction(db, tenant_id, event, queued.prompt, trx)
        if (!pending) return []
      }

      async function record(
        outcome: Outcome,
        step_index?: number,
        conversation_id?: string,
        denied_reason?: Denial,
      ): Promise<Run[]> {
        await updateInteraction(db, key, { outcome, step_index, conversation_id, denied_reason }, trx)
        return []
      }

      const current = await conversation(db, tenant_id, event.contactId, trx)
      if (current?.finished_at) return record('ignored', undefined, current.id)
      if (queued?.active_conversation_id && queued.active_conversation_id !== current?.id)
        return record('denied', undefined, undefined, 'conversation_active')
      if (queued?.prompt && current?.id !== queued.prompt.conversation_id) return record('ignored')
      if (current) {
        const { sending, promptIndex, delay } = replyPrompt(current)
        if (queued?.prompt && promptIndex !== queued.prompt.step_index) return record('ignored')
        if (!current.expires_at || current.steps[promptIndex + 1]?.type !== event.type)
          return record('denied', undefined, current.id, 'conversation_active')
        const replyTo = event.type === 'dm.received' && event.replyTo
        if (replyTo && current.steps[promptIndex].type !== 'dm.send') return record('ignored')
        const prompt = await findPrompt(db, current, promptIndex, trx)
        const sent = prompt?.retried_at ?? prompt?.attempted_at
        if (sent && event.occurredAt !== null && event.occurredAt < sent.getTime()) return record('ignored')
        // A queued reply can only resume this prompt, even if the conversation ends before redelivery.
        if (queued && (sending || (replyTo && !prompt?.result_id))) {
          await publish(
            db,
            'inbox',
            {
              tenant_id,
              event,
              prompt: { conversation_id: current.id, step_index: promptIndex },
            },
            delay,
            trx,
          )
          return record('deferred', promptIndex + 1, current.id)
        }
        if (sending) throw new Error('Prompt delivery is unresolved. Defer this event.')
        if (replyTo) {
          if (!prompt?.result_id) throw new Error('Missing legacy prompt receipt. Defer this event for reconciliation.')
          if (replyTo !== prompt.result_id) return record('ignored')
        }
        if (!replyTo && !sent && event.occurredAt !== null && event.occurredAt < current.updated_at.getTime())
          return record('ignored')
        const step_index = advance(current.steps, current.step_index, event)
        if (step_index === current.step_index) return record('unmatched', current.step_index, current.id)
        await record('matched', current.step_index, current.id)
        return [await move(db, current, step_index, replyContext(event), trx)]
      }

      if (event.type === 'dm.received' && event.replyTo && (await receiptOwner(db, tenant_id, event.replyTo, trx)))
        return record('ignored')

      const enabled = await enabledAutomations(db, tenant_id, event.contactId, trx)
      const opening = matchOpening(enabled, event)
      if (!opening) return record('unmatched', 0)
      const { item, maxConversationsPerPerson } = opening
      // Holding the contact lock makes this check and the new start atomic across revisions.
      if (maxConversationsPerPerson !== null) {
        const count = await conversationCount(db, tenant_id, event.contactId, item.id, trx)
        if (Number(count.total) >= maxConversationsPerPerson)
          return record('denied', 0, undefined, 'conversation_limit')
      }
      const run = await insertConversation(db, key, event.contactId, opening, trx)
      await record('matched', 0, run.id)
      await enqueue(db, run, trx)
      return [run]
    },
    transaction,
  )
}

type ActionKey = Pick<ActionRecord, 'tenant_id' | 'conversation_id' | 'step_index'>

function waitingPrompt(db: Database, key: ActionKey, trx?: Transaction) {
  return (trx ?? db)
    .selectFrom('conversations')
    .select('steps')
    .where('tenant_id', '=', key.tenant_id)
    .where('id', '=', key.conversation_id)
    .where('step_index', '=', key.step_index + 1)
    .where('status', '=', 'waiting')
    .executeTakeFirst()
}

function insertPromptReceipt(db: Database, key: ActionKey, result_id: string, trx?: Transaction) {
  return (trx ?? db)
    .insertInto('actions')
    .values({
      tenant_id: key.tenant_id,
      conversation_id: key.conversation_id,
      step_index: key.step_index,
      status: 'accepted',
      result_id,
      attempts: 1,
    })
    .execute()
}

// Only a verified delivery record can establish which prompt an old reply belongs to.
export async function restorePromptReceipt(db: Database, key: ActionKey, result_id: string) {
  return atomic(db, async (trx) => {
    const accountId = await lockAction(db, key, trx)
    const run = await waitingPrompt(db, key, trx)
    if (!run || !accountId || run.steps[key.step_index]?.type !== 'dm.send' || !result_id.trim()) {
      throw new InputError('No matching prompt awaiting a receipt.')
    }
    if (await receiptInUse(db, key.tenant_id, result_id, trx)) throw new InputError('Receipt already in use.')
    await insertPromptReceipt(db, key, result_id, trx)
  })
}

function pendingRun(db: Database, key: ActionKey, trx?: Transaction) {
  return (trx ?? db)
    .selectFrom('conversations')
    .selectAll()
    .where('tenant_id', '=', key.tenant_id)
    .where('id', '=', key.conversation_id)
    .where('step_index', '=', key.step_index)
    .where('status', '=', 'running')
    .executeTakeFirst()
}

function markSending(db: Database, run: Run, key: ActionKey & { attempts?: number }, trx?: Transaction) {
  return (trx ?? db)
    .updateTable('actions')
    .set({
      status: 'sending',
      attempts: sql`attempts + 1`,
      attempted_at: sql`case when attempts = 0 then statement_timestamp() else attempted_at end`,
      retried_at: sql`case when attempts > 0 then statement_timestamp() end`,
    })
    .where('tenant_id', '=', run.tenant_id)
    .where('conversation_id', '=', run.id)
    .where('step_index', '=', run.step_index)
    .where('status', '=', 'pending')
    .where('attempts', '<=', maxRetries)
    .$if(key.attempts !== undefined, (q) => q.where('attempts', '=', key.attempts ?? 0))
    .returningAll()
    .executeTakeFirst()
}

function setReplyDeadline(db: Database, run: Run, trx?: Transaction) {
  return (trx ?? db)
    .updateTable('conversations')
    .set({ expires_at: deadline })
    .where('tenant_id', '=', run.tenant_id)
    .where('id', '=', run.id)
    .execute()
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
      const claimed = await markSending(db, run, key, trx)
      if (!claimed) return
      if (prompt) await setReplyDeadline(db, run, trx)
      const trigger = run.steps.slice(0, run.step_index).findLast((s) => s.kind === 'trigger')
      const claim = { ...claimed, accountId, step, contactId: run.contact_id }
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

function conversationStatus(status: ActionRecord['status']) {
  if (status === 'failed') return 'failed'
  return 'running'
}

function markDelivery(
  db: Database,
  run: Run,
  attempts: number,
  status: ActionRecord['status'],
  result_id: string | null,
  trx?: Transaction,
) {
  return (trx ?? db)
    .updateTable('actions')
    .set({ status, result_id })
    .where('tenant_id', '=', run.tenant_id)
    .where('conversation_id', '=', run.id)
    .where('step_index', '=', run.step_index)
    .where('status', '=', 'sending')
    .where('attempts', '=', attempts)
    .returning('status')
    .executeTakeFirst()
}

function insertDeadLetter(db: Database, action: ActionKey & { attempts: number }, trx?: Transaction) {
  return (trx ?? db)
    .insertInto('dead_letters')
    .values({ ...action, reason: 'transient_retries_exhausted' })
    .execute()
}

function updateConversationStatus(db: Database, run: Run, status: ActionRecord['status'], trx?: Transaction) {
  return (trx ?? db)
    .updateTable('conversations')
    .set({ status: conversationStatus(status), expires_at: null })
    .where('tenant_id', '=', run.tenant_id)
    .where('id', '=', run.id)
    .returningAll()
    .executeTakeFirstOrThrow()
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
      let delivery = deliveryResult(result, claim.attempts)
      if (delivery.result_id && (await receiptInUse(db, claim.tenant_id, delivery.result_id, trx)))
        delivery = { status: 'unknown', result_id: null }
      const { status, result_id } = delivery
      const updated = await markDelivery(db, run, claim.attempts, status, result_id, trx)
      if (!updated) return
      if (result_id)
        return move(db, run, advance(run.steps, run.step_index, { type: step.type, resultId: result_id }), {}, trx)
      if (status === 'unknown') return run
      const { tenant_id, conversation_id, step_index, attempts } = claim
      const action = { tenant_id, conversation_id, step_index, attempts }
      if (status === 'pending') {
        const base = 2 ** attempts
        await publish(db, 'outbox', action, base + Math.floor(Math.random() * base), trx)
      }
      if (status === 'failed' && 'error' in result && result.error === 'transient') {
        await insertDeadLetter(db, action, trx)
      }
      return updateConversationStatus(db, run, status, trx)
    },
    transaction,
  )
}

function liveProfile(db: Database, accountId: string) {
  return db
    .selectFrom('tenants')
    .select('tenant_id')
    .where('instagram_account_id', '=', accountId)
    .where('test', '=', false)
    .executeTakeFirst()
}

export async function deliveryCandidates(db: Database, accountId: string) {
  const profile = await liveProfile(db, accountId)
  if (!profile) return []
  const { tenant_id } = profile
  await expireWaits(db, tenant_id)
  return db
    .selectFrom('actions as a')
    .innerJoin('conversations as e', (join) =>
      join
        .onRef('e.tenant_id', '=', 'a.tenant_id')
        .onRef('e.id', '=', 'a.conversation_id')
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

type DeliveryCandidate = Awaited<ReturnType<typeof deliveryCandidates>>[number]

function updateDeliveryHistory(
  db: Database,
  candidate: DeliveryCandidate,
  result: {
    status: 'unknown' | 'accepted'
    result_id: string | null
    history_status: HistoryResult['status'] | 'unavailable'
  },
  trx?: Transaction,
) {
  const { tenant_id, conversation_id, step_index, attempts } = candidate
  return (trx ?? db)
    .updateTable('actions')
    .set({
      ...result,
      history_checked_at: sql`statement_timestamp()`,
    })
    .where('tenant_id', '=', tenant_id)
    .where('conversation_id', '=', conversation_id)
    .where('step_index', '=', step_index)
    .where('attempts', '=', attempts)
    .where('status', '=', candidate.status)
    .where(
      sql<boolean>`date_trunc('milliseconds',history_checked_at) is not distinct from ${candidate.history_checked_at}::timestamptz`,
    )
    .returning('status')
    .executeTakeFirst()
}

export async function recordDeliveryHistory(
  db: Database,
  accountId: string,
  candidate: DeliveryCandidate,
  observation: HistoryResult | { status: 'unavailable' },
) {
  const { tenant_id, step_index } = candidate
  return atomic(db, async (trx) => {
    if ((await lockAction(db, candidate, trx)) !== accountId) return
    const run = await pendingRun(db, candidate, trx)
    if (!run) return
    async function historyUpdate() {
      const unresolved = { status: 'unknown', result_id: null } as const
      if (observation.status !== 'matched') return { ...unresolved, history_status: observation.status }
      const used = await receiptInUse(db, tenant_id, observation.resultId, trx)
      if (used) return { ...unresolved, history_status: 'ambiguous' } as const
      return { status: 'accepted', result_id: observation.resultId, history_status: 'matched' } as const
    }
    const result = await historyUpdate()
    const updated = await updateDeliveryHistory(db, candidate, result, trx)
    if (!updated) return
    if (result.history_status === 'matched') await move(db, run, step_index + 1, { recovered: true }, trx)
    return result.history_status
  })
}
