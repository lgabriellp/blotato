import { InputError, type SandboxMessage, type TestConversation, validateConfig } from '@bloatato/contracts'
import type { InstagramEvent } from '@bloatato/instagram'
import { type Generated, sql } from 'kysely'
import type { Audit, Database, Transaction } from './database.ts'
import { readConfig } from './legacy.ts'
import { publish } from './queue.ts'
import { atomic } from './transaction.ts'

export const sandboxTenant = '48607c3d-4979-4d99-950c-dc6f4682b4ca'
export const sandboxAccount = 'test:sandbox'
export type SandboxSession = Audit &
  Pick<SandboxMessage, 'tenant_id' | 'automation_id' | 'revision' | 'username'> & { id: string }
export type SandboxEvent = Audit &
  Pick<SandboxMessage, 'session_id' | 'step_index' | 'event_id' | 'type'> & { queued: Generated<boolean> }

function lockSession(db: Database, session_id: string, trx?: Transaction) {
  return sql`select pg_advisory_xact_lock(hashtextextended(${session_id},0))`.execute(trx ?? db)
}

function findSourceDraft(db: Database, message: SandboxMessage, trx?: Transaction) {
  const { tenant_id, automation_id, revision } = message
  return (trx ?? db)
    .selectFrom('automations')
    .select('draft_config')
    .where('tenant_id', '=', tenant_id)
    .where('id', '=', automation_id)
    .where('revision', '=', revision)
    .where('archived_at', 'is', null)
    .forShare()
    .executeTakeFirst()
}

function latestAttempt(db: Database, session_id: string, trx?: Transaction) {
  return (trx ?? db)
    .selectFrom('sandbox_results as e')
    .innerJoin('sandbox_sessions as s', 's.id', 'e.session_id')
    .select(['s.tenant_id', 's.automation_id', 's.revision', 's.username', 'e.event_id', 'e.step_index', 'e.outcome'])
    .where('e.session_id', '=', session_id)
    .orderBy('e.created_at', 'desc')
    .executeTakeFirst()
}

function sessionConversation(db: Database, session_id: string, trx?: Transaction) {
  return (trx ?? db)
    .selectFrom('conversations')
    .select(['step_index', 'status'])
    .where('tenant_id', '=', sandboxTenant)
    .where('sandbox_session_id', '=', session_id)
    .executeTakeFirst()
}

function insertSession(db: Database, message: SandboxMessage, trx?: Transaction) {
  const { session_id, tenant_id, automation_id, revision, username } = message
  return (trx ?? db)
    .insertInto('sandbox_sessions')
    .values({ id: session_id, tenant_id, automation_id, revision, username })
    .execute()
}

function insertSessionAutomation(
  db: Database,
  session_id: string,
  revision: number,
  config: ReturnType<typeof validateConfig>,
  trx?: Transaction,
) {
  const now = new Date().toISOString()
  return (trx ?? db)
    .insertInto('automations')
    .values({
      tenant_id: sandboxTenant,
      id: session_id,
      revision,
      draft_config: config,
      active_config: config,
      active_revision: revision,
      approved_at: now,
      enabled_at: now,
    })
    .execute()
}

function insertAttempt(db: Database, message: SandboxMessage, trx?: Transaction) {
  const { session_id, step_index, event_id, type } = message
  return (trx ?? db).insertInto('sandbox_events').values({ session_id, step_index, event_id, type }).execute()
}

// Each test has a private copy of the saved revision. Its ID also identifies the synthetic contact.
export function prepareTest(db: Database, message: SandboxMessage) {
  const { tenant_id, automation_id, revision, username, session_id, step_index, event_id, type } = message
  if (tenant_id.toLowerCase() === sandboxTenant) throw new InputError('Choose a saved automation.')
  return atomic(db, async (trx) => {
    await lockSession(db, session_id, trx)
    const source = await findSourceDraft(db, message, trx)
    if (!source) throw new InputError('This version has changed. Reopen the automation to test it.')
    const config = validateConfig(readConfig(source.draft_config))
    if (config.steps[step_index]?.type !== type) throw new InputError('Check the next step and try again.')
    const last = await latestAttempt(db, session_id, trx)
    if (last) {
      if (
        last.tenant_id !== tenant_id ||
        last.automation_id !== automation_id ||
        last.revision !== revision ||
        last.username !== username
      )
        throw new InputError('Start a new test for this automation.')
      if (last.event_id === event_id && last.step_index === step_index) return
      const run = await sessionConversation(db, session_id, trx)
      if (
        !last.outcome ||
        last.outcome === 'deferred' ||
        (run && run.status !== 'waiting') ||
        (run?.step_index ?? 0) !== step_index
      )
        throw new InputError('This conversation has changed. Start a new test.')
    }
    if (!last) {
      if (step_index !== 0) throw new InputError('Start with the first message.')
      await insertSession(db, message, trx)
      await insertSessionAutomation(db, session_id, revision, config, trx)
    }
    await insertAttempt(db, message, trx)
  })
}

function testProfile(db: Database, trx?: Transaction) {
  return (trx ?? db)
    .selectFrom('tenants')
    .select('tenant_id')
    .where('tenant_id', '=', sandboxTenant)
    .where('test', '=', true)
    .where('instagram_account_id', '=', sandboxAccount)
    .executeTakeFirstOrThrow()
}

function markQueued(db: Database, event: InstagramEvent, trx?: Transaction) {
  return (trx ?? db)
    .updateTable('sandbox_events')
    .set({ queued: true })
    .where('session_id', '=', event.contactId)
    .where('event_id', '=', event.eventId)
    .where('type', '=', event.type)
    .where('queued', '=', false)
    .executeTakeFirst()
}

export function enqueueTest(db: Database, events: InstagramEvent[]) {
  const [event] = events
  if (events.length !== 1 || event.accountId !== sandboxAccount) throw new InputError('Invalid sandbox event.')
  return atomic(db, async (trx) => {
    const profile = await testProfile(db, trx)
    const queued = await markQueued(db, event, trx)
    if (!queued.numUpdatedRows) return 0
    await publish(db, 'inbox', { tenant_id: profile.tenant_id, event }, 0, trx)
    return 1
  })
}

export async function testResult(db: Database, message: SandboxMessage) {
  const event = await db
    .selectFrom('sandbox_results')
    .select('outcome')
    .where('event_id', '=', message.event_id)
    .where('session_id', '=', message.session_id)
    .executeTakeFirstOrThrow()
  if (!event.outcome || event.outcome === 'deferred') return
  if (event.outcome !== 'matched') return { index: message.step_index }
  const run = await sessionConversation(db, message.session_id)
  if (!run) throw new Error('Missing sandbox conversation')
  if (run.status === 'running') return
  if (run.status !== 'completed' && run.status !== 'waiting')
    throw new InputError('This conversation ended. Start a new test to try again.')
  return { index: run.step_index }
}

export async function testHistory(db: Database, tenant: string, session?: string, conversation?: string) {
  const { rows } = await sql<TestConversation>`
    with recent as (
      select s.id as session_id, s.automation_id, s.username, max(ev.created_at) as latest
      from sandbox_sessions s join sandbox_events ev on ev.session_id=s.id
      where s.tenant_id = ${tenant} and (${session ?? null}::uuid is null or s.id=${session ?? null})
        and (${conversation ?? null}::uuid is null or s.id in (
          select sandbox_session_id from conversations where tenant_id=${sandboxTenant} and id=${conversation ?? null}
        ))
      group by s.id order by latest desc limit 100
    )
    select r.session_id, r.automation_id, e.id as conversation_id, a.draft_config->>'name' as name, a.revision, r.username,
      coalesce(e.status,'new') as status, case when e.status is null or e.status='waiting' then a.draft_config->'steps'->coalesce(e.step_index,0) end as next,
      (select jsonb_agg(t order by t.at, t.step) from (
        select s.created_at as at, s.type, s.step_index as step, a.draft_config->'steps'->s.step_index as rule, null::text as reply,
          case when s.outcome is not null then s.outcome
            when s.queued then 'queued' else 'requested' end as status
        from sandbox_results s where s.session_id=r.session_id
        union all
        select d.created_at, e.steps->d.step_index->>'type', d.step_index, null::jsonb, e.steps->d.step_index->>'text', d.status
        from actions d where d.tenant_id=e.tenant_id and d.conversation_id=e.id
      ) t) as events
    from recent r
    join automations a on a.tenant_id=${sandboxTenant} and a.id=r.session_id
    left join conversations e on e.tenant_id=a.tenant_id and e.sandbox_session_id=r.session_id
    order by r.latest desc
  `.execute(db)
  return rows
}
