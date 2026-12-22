import { defaults, type Step } from '@bloatato/contracts'
import type { InstagramEvent } from '@bloatato/instagram'
import { random } from '@bloatato/testing/random'
import { onTestFinished } from 'vitest'
import { migratePostgres as migrateBase } from '#base-migration'
import { actions, deadLetters, migrationSession, seedProfile } from '../src/fixtures.ts'
import { migrateBeforeConversations, migratePostgres } from '../src/migrate.ts'
import { read } from '../src/queue.ts'
import { receiveEvent } from '../src/runtime.ts'

type LegacyJob = {
  tenant_id: string
  execution_id: string
  step_index: number
}

export class TestEnv {
  private session!: ReturnType<typeof migrationSession>
  private error: unknown
  setupDatabase() {
    this.session = migrationSession()
    onTestFinished(() => this.session.pglite.close())
  }
  async setupDeployedDatabase() {
    this.setupDatabase()
    await this.session.query('create role api; create role console; create role worker')
    await migrateBase(this.session.query, true)
  }
  async setupPreviousSchema() {
    this.setupDatabase()
    await this.session.pglite.transaction(migrateBeforeConversations)
  }
  async migrateWithFailure({ statement }: { statement: string }) {
    const { query } = this.session
    try {
      await migratePostgres((sql) => {
        if (sql.includes(statement)) return query('select 1/0')
        return query(sql)
      })
    } catch (error) {
      this.error = error
    }
  }
  getMigrationError() {
    return this.error
  }
  async getTables() {
    return (
      await this.session.pglite.query(
        "select to_regclass('public.tenants') as tenants, to_regclass('pgmq.meta') as queues",
      )
    ).rows
  }
  migrate({ runtimeRoles = false } = {}) {
    return migratePostgres(this.session.query, runtimeRoles)
  }
  async insertProfile({ tenantId, handle }: { tenantId: string; handle: string }) {
    await this.session.pglite.query("insert into tenants(tenant_id,name,handle) values ($1,'North',$2)", [
      tenantId,
      handle,
    ])
  }
  async getProfiles() {
    return (await this.session.pglite.query('select tenant_id, test from tenants order by test, tenant_id')).rows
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
    await seedProfile(this.session.db, tenantId, accountId, false)
    const automationId = random.id()
    const { name, cover, replyDays } = defaults
    const config = { name, cover, replyDays, steps }
    await this.session.pglite.query(
      `insert into automations (tenant_id,id,draft_config,active_config,revision,active_revision,enabled_at)
       values ($1,$2,$3,$4,2,1,now())`,
      [
        tenantId,
        automationId,
        JSON.stringify({ ...config, maxStarts: draftLimit }),
        JSON.stringify({ ...config, maxStarts: activeLimit }),
      ],
    )
    return automationId
  }
  async getAutomation({ automationId }: { automationId: string }) {
    return this.session.db
      .selectFrom('automations')
      .selectAll()
      .where('id', '=', automationId)
      .executeTakeFirstOrThrow()
  }
  async insertInteraction({
    tenantId,
    event,
    deniedReason,
  }: {
    tenantId: string
    event: InstagramEvent
    deniedReason?: 'start_limit'
  }) {
    await this.session.pglite.query(
      'insert into interactions (tenant_id,event_type,event_id,contact_id,denied_reason) values ($1,$2,$3,$4,$5)',
      [tenantId, event.type, event.eventId, event.contactId, deniedReason ?? null],
    )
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
    await this.session.pglite.query(
      `insert into executions (tenant_id,id,automation_id,automation_revision,event_type,event_id,contact_id,steps,
        step_index,status,expires_at,finished_at)
       select tenant_id,$3,id,active_revision,$4,$5,$6,active_config->'steps',$7,$8,
        case when $8='waiting' then now()+interval '1 day' end,case when $8='failed' then now() end
       from automations where tenant_id=$1 and id=$2`,
      [tenantId, automationId, conversationId, event.type, event.eventId, event.contactId, step, status],
    )
    return conversationId
  }
  async insertAction({
    job,
    status,
    attempts,
    receipt,
  }: {
    job: LegacyJob
    status: 'pending' | 'failed' | 'accepted'
    attempts: number
    receipt?: string
  }) {
    await this.session.pglite.query(
      'insert into actions (tenant_id,execution_id,step_index,status,attempts,result_id) values ($1,$2,$3,$4,$5,$6)',
      [job.tenant_id, job.execution_id, job.step_index, status, attempts, receipt ?? null],
    )
  }
  async insertDeadLetter({ job, attempts }: { job: LegacyJob; attempts: number }) {
    await this.session.pglite.query(
      "insert into dead_letters (tenant_id,execution_id,step_index,attempts,reason) values ($1,$2,$3,$4,'permanent')",
      [job.tenant_id, job.execution_id, job.step_index, attempts],
    )
  }
  async enqueue({ queue, message, delay = 0 }: { queue: 'inbox' | 'outbox'; message: object; delay?: number }) {
    await this.session.pglite.query('select pgmq.send($1::text,$2::jsonb,$3::integer)', [
      queue,
      JSON.stringify(message),
      delay,
    ])
  }
  async getJobs({ queue }: { queue: 'inbox' | 'outbox' }) {
    return (
      await this.session.pglite.query<{ message: object }>(
        `select msg_id,read_ct,vt,message from pgmq.q_${queue} order by msg_id`,
      )
    ).rows
  }
  async processQueuedDm() {
    const { message } = await read(this.session.db, 'inbox')
    await receiveEvent(this.session.db, message.event, message)
  }
  async getInteraction({ event }: { event: InstagramEvent }) {
    return this.session.db
      .selectFrom('interactions')
      .selectAll()
      .where('event_id', '=', event.eventId)
      .executeTakeFirstOrThrow()
  }
  getActions({ tenantId }: { tenantId: string }) {
    return actions(this.session.db, tenantId)
  }
  getDeadLetters({ tenantId }: { tenantId: string }) {
    return deadLetters(this.session.db, tenantId)
  }
}
