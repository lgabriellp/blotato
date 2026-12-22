import { defaults, type Step } from '@blotato/contracts'
import type { InstagramEvent } from '@blotato/instagram'
import { type EventId, random } from '@blotato/testing/random'
import { sql } from 'kysely'
import { onTestFinished } from 'vitest'
import { smokeSession as deployedSession } from '#base-migration'
import { up as installBaseline } from '../src/001_baseline.ts'
import type { Database } from '../src/database.ts'
import { actions, deadLetters, migrationSession, seedProfile } from '../src/fixtures.ts'
import { migrate } from '../src/migrate.ts'
import { read } from '../src/queue.ts'
import { receiveEvent } from '../src/runtime.ts'

type Job = { tenant_id: string; conversation_id: string; step_index: number }

export class TestEnv {
  private db!: Database
  private error: unknown
  setupDatabase() {
    this.db = migrationSession().db
    onTestFinished(() => this.db.destroy())
  }
  async setupDeployedDatabase() {
    this.db = (await deployedSession()).db
    onTestFinished(() => this.db.destroy())
  }
  async setupUnversionedDatabase() {
    this.setupDatabase()
    await installBaseline(this.db)
  }
  async tryMigration({ runtimeRoles = false } = {}) {
    try {
      await this.migrate({ runtimeRoles })
    } catch (error) {
      this.error = error
    }
  }
  getMigrationError() {
    return this.error
  }
  async getTables() {
    return (
      await sql`select to_regclass('public.tenants') as tenants, to_regclass('pgmq.meta') as queues,
       to_regclass('public.kysely_migration') as migrations`.execute(this.db)
    ).rows
  }
  async getVersions() {
    return (await sql<{ name: string }>`select name from kysely_migration order by name`.execute(this.db)).rows.map(
      (row) => row.name,
    )
  }
  migrate({ runtimeRoles = false } = {}) {
    return migrate(this.db, runtimeRoles)
  }
  async insertProfile({ tenantId, handle }: { tenantId: string; handle: string }) {
    await this.db.insertInto('tenants').values({ tenant_id: tenantId, name: 'North', handle }).execute()
  }
  async getProfiles() {
    return this.db.selectFrom('tenants').select(['tenant_id', 'test']).orderBy('test').orderBy('tenant_id').execute()
  }
  async setupAutomation({
    tenantId,
    accountId,
    steps,
    draftLimit,
    activeLimit,
  }: {
    tenantId: string
    accountId: string
    steps: Step[]
    draftLimit: number | null
    activeLimit: number | null
  }) {
    await seedProfile(this.db, tenantId, accountId, false)
    const automationId = random.id()
    const config = { ...defaults, name: random.text(), steps }
    await this.db
      .insertInto('automations')
      .values({
        tenant_id: tenantId,
        id: automationId,
        revision: 2,
        active_revision: 1,
        enabled_at: new Date().toISOString(),
        draft_config: { ...config, maxConversationsPerPerson: draftLimit },
        active_config: { ...config, maxConversationsPerPerson: activeLimit },
      })
      .execute()
    return automationId
  }
  async getAutomation({ automationId }: { automationId: string }) {
    return this.db.selectFrom('automations').selectAll().where('id', '=', automationId).executeTakeFirstOrThrow()
  }
  async insertInteraction({
    tenantId,
    event,
    deniedReason,
    conversationId,
    step,
  }: {
    tenantId: string
    event: InstagramEvent
    deniedReason?: 'conversation_limit'
    conversationId?: string
    step?: number
  }) {
    await this.db
      .insertInto('interactions')
      .values({
        tenant_id: tenantId,
        event_type: event.type,
        event_id: event.eventId,
        contact_id: event.contactId,
        occurred_at: null,
        denied_reason: deniedReason,
        conversation_id: conversationId,
        step_index: step,
        outcome: (deniedReason && 'denied') || (conversationId && 'deferred') || null,
      })
      .execute()
  }
  async insertConversation({
    tenantId,
    automationId,
    event,
    step,
    status,
  }: {
    tenantId: string
    automationId: string
    event: InstagramEvent
    step: number
    status: 'running' | 'waiting' | 'failed'
  }) {
    await this.insertInteraction({ tenantId, event })
    const conversationId = random.id()
    await sql`insert into conversations (tenant_id,id,automation_id,automation_revision,event_type,event_id,contact_id,steps,
        step_index,status,expires_at,finished_at)
       select tenant_id,${conversationId},id,active_revision,${event.type},${event.eventId},${event.contactId},active_config->'steps',${step},${status},
        case when ${status}::text='waiting' then now()+interval '1 day' end,case when ${status}::text='failed' then now() end
       from automations where tenant_id=${tenantId} and id=${automationId}`.execute(this.db)
    await this.db
      .updateTable('interactions')
      .set({ outcome: 'matched', conversation_id: conversationId, step_index: 0 })
      .where('tenant_id', '=', tenantId)
      .where('event_id', '=', event.eventId)
      .execute()
    return conversationId
  }
  async insertAction({
    job,
    status,
    attempts,
    receipt,
  }: {
    job: Job
    status: 'pending' | 'failed' | 'accepted'
    attempts: number
    receipt?: string
  }) {
    await this.db
      .insertInto('actions')
      .values({ ...job, status, attempts, result_id: receipt ?? null })
      .execute()
  }
  async insertDeadLetter({ job, attempts }: { job: Job; attempts: number }) {
    await this.db
      .insertInto('dead_letters')
      .values({ ...job, attempts, reason: 'transient_retries_exhausted' })
      .execute()
  }
  async enqueue({ queue, message, delay = 0 }: { queue: 'inbox' | 'outbox'; message: object; delay?: number }) {
    await sql`select pgmq.send(${queue}::text,${JSON.stringify(message)}::jsonb,${delay}::integer)`.execute(this.db)
  }
  async getJobs({ queue }: { queue: 'inbox' | 'outbox' }) {
    return (
      await sql`select msg_id,read_ct,vt,message from pgmq.${sql.id(`q_${queue}`)} order by msg_id`.execute(this.db)
    ).rows
  }
  async setupSandboxEvent({
    sessionId,
    sandboxTenant,
    eventId,
    tenantId,
    automationId,
  }: {
    sessionId: string
    sandboxTenant: string
    eventId: EventId
    tenantId: string
    automationId: string
  }) {
    await this.db
      .insertInto('sandbox_sessions')
      .values({
        tenant_id: tenantId,
        id: sessionId,
        automation_id: automationId,
        username: random.username(),
        revision: 1,
      })
      .execute()
    await this.db
      .insertInto('sandbox_events')
      .values({ event_id: eventId, session_id: sessionId, step_index: 0, type: 'dm.received', message_hash: null })
      .execute()
    await this.db
      .insertInto('interactions')
      .values({
        tenant_id: sandboxTenant,
        event_id: eventId,
        event_type: 'dm.received',
        contact_id: sessionId,
        occurred_at: null,
        outcome: 'unmatched',
      })
      .execute()
  }
  async getSandboxViewPresence() {
    const { rows } = await sql<{
      present: boolean
    }>`select to_regclass('public.sandbox_results') is not null as present`.execute(this.db)
    return rows[0].present
  }
  async getSandboxOutcome({ eventId }: { eventId: EventId }) {
    return (
      await this.db
        .selectFrom('sandbox_events')
        .select('outcome')
        .where('event_id', '=', eventId)
        .executeTakeFirstOrThrow()
    ).outcome
  }
  async getEventTimestamp({ eventId }: { eventId: EventId }) {
    return (
      await this.db
        .selectFrom('sandbox_events')
        .select('updated_at')
        .where('event_id', '=', eventId)
        .executeTakeFirstOrThrow()
    ).updated_at
  }
  async processQueuedDm() {
    const { message } = await read(this.db, 'inbox')
    await receiveEvent(this.db, message.event, message)
  }
  async getInteraction({ event }: { event: InstagramEvent }) {
    return this.db
      .selectFrom('interactions')
      .selectAll()
      .where('event_id', '=', event.eventId)
      .executeTakeFirstOrThrow()
  }
  getActions({ tenantId }: { tenantId: string }) {
    return actions(this.db, tenantId)
  }
  getDeadLetters({ tenantId }: { tenantId: string }) {
    return deadLetters(this.db, tenantId)
  }
}
