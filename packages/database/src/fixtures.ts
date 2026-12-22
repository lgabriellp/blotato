import { PGlite } from '@electric-sql/pglite'
import { Kysely, PGliteDialect, sql } from 'kysely'
import type { Database } from './database.ts'
import { migratePostgres } from './migrate.ts'

export function migrationSession() {
  const pglite = new PGlite()
  const db: Database = new Kysely({ dialect: new PGliteDialect({ pglite }) })
  const query = async <T>(statement: string) => {
    if (statement.startsWith('select')) return pglite.query<T>(statement)
    await pglite.exec(statement)
    return { rows: [] }
  }
  return { pglite, db, query }
}

export async function smokeSession() {
  const { db, pglite, query } = migrationSession()
  try {
    await pglite.exec('create role api; create role console; create role worker')
    await migratePostgres(query, true)
    const profile = await db
      .selectFrom('tenants')
      .selectAll()
      .where('instagram_account_id', '=', 'test:smoke')
      .executeTakeFirstOrThrow()
    return {
      db,
      profile,
      setRole(role: 'console' | 'worker' | 'api') {
        return sql`set role ${sql.id(role)}`.execute(db)
      },
      readInbox: () => pglite.query('select * from pgmq.q_inbox'),
      changeTestFlag: () => pglite.query('update tenants set test=false'),
    }
  } catch (error) {
    await db.destroy()
    throw error
  }
}

export function seedProfile(db: Database, tenant_id: string, accountId: string, test: boolean) {
  return db
    .insertInto('tenants')
    .values({
      tenant_id,
      test,
      name: 'Shop',
      handle: `shop_${tenant_id.slice(0, 8)}`,
      instagram_account_id: accountId,
    })
    .execute()
}

export function actions(db: Database, tenant_id: string) {
  return db.selectFrom('actions').selectAll().where('tenant_id', '=', tenant_id).orderBy('step_index').execute()
}

export function conversations(db: Database, tenant_id: string) {
  return db.selectFrom('conversations').selectAll().where('tenant_id', '=', tenant_id).execute()
}

export function interactions(db: Database, tenant_id: string) {
  return db
    .selectFrom('interactions')
    .select(['event_id', 'denied_reason'])
    .where('tenant_id', '=', tenant_id)
    .execute()
}

export function deadLetters(db: Database, tenant_id: string) {
  return db.selectFrom('dead_letters').selectAll().where('tenant_id', '=', tenant_id).execute()
}

export function setAttempt(db: Database, tenant_id: string, attempted_at: Date, step?: number, retried_at?: Date) {
  let update = db.updateTable('actions').set({ attempted_at, retried_at }).where('tenant_id', '=', tenant_id)
  if (step !== undefined) update = update.where('step_index', '=', step)
  return update.returning(['status', 'attempts', 'result_id']).execute()
}

export function ageHistoryCheck(db: Database, tenant_id: string, step: number) {
  return db
    .updateTable('actions')
    .set({ history_checked_at: sql`statement_timestamp() - interval '6 minutes'` })
    .where('tenant_id', '=', tenant_id)
    .where('step_index', '=', step)
    .execute()
}

export function expireConversations(db: Database, tenant_id: string) {
  return db
    .updateTable('conversations')
    .set({ expires_at: new Date(0) })
    .where('tenant_id', '=', tenant_id)
    .execute()
}

// Moves a waiting conversation into a state the worker would reach: running its next action, or failed.
export function setConversationStatus(db: Database, tenant_id: string, status: 'running' | 'failed') {
  const query = db.updateTable('conversations').where('tenant_id', '=', tenant_id).where('status', '=', 'waiting')
  function transition() {
    if (status === 'running')
      return query.set((eb) => ({ status, expires_at: null, step_index: eb('step_index', '+', 1) }))
    return query.set({ status, expires_at: null, finished_at: new Date() })
  }
  return transition().execute()
}

export async function makeVisible(db: Database, tenant_id: string, queue: 'inbox' | 'outbox') {
  const table = sql.table(`pgmq.q_${queue}`)
  const { rows } =
    await sql`update ${table} set vt=clock_timestamp() where message->>'tenant_id'=${tenant_id} returning 1`.execute(db)
  return rows.length
}

export async function outboxDelays(db: Database, tenant_id: string) {
  const { rows } = await sql<{
    delay: number
  }>`select extract(epoch from vt-enqueued_at)::float as delay from pgmq.q_outbox
 where message->>'tenant_id'=${tenant_id}`.execute(db)
  return rows
}
