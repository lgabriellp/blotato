import { InputError } from '@bloatato/contracts'
import { sql } from 'kysely'
import { Client } from 'pg'
import type { Database } from './database.ts'
import { migratePostgres } from './migrate.ts'
import { sandboxTenant } from './sandbox.ts'

export async function migrateDatabase(connectionString: string, runtimeRoles: boolean) {
  const client = new Client({ connectionString })
  try {
    await client.connect()
    await migratePostgres((query) => client.query(query), runtimeRoles)
  } finally {
    await client.end()
  }
}

export function listProfiles(db: Database) {
  return db
    .selectFrom('tenants')
    .select(['tenant_id', 'handle', 'instagram_account_id', 'test'])
    .where('tenant_id', '!=', sandboxTenant)
    .orderBy('handle')
    .execute()
}

function unresolved(tenant: string) {
  return sql<boolean>`tenant_id = ${tenant} and resolved_at is null and reason = 'transient_retries_exhausted'
      and exists (select from actions a where (a.tenant_id,a.conversation_id,a.step_index,a.attempts) =
        (dead_letters.tenant_id,dead_letters.conversation_id,dead_letters.step_index,dead_letters.attempts)
        and a.status='failed')`
}

export function openDeadLetters(db: Database, tenant: string) {
  return db.selectFrom('dead_letters').selectAll().where(unresolved(tenant)).orderBy('created_at').execute()
}

export async function resolveDeadLetter(db: Database, tenant: string, id: string, step: number) {
  const updated = await db
    .updateTable('dead_letters')
    .set({ resolved_at: sql`statement_timestamp()` })
    .where(unresolved(tenant))
    .where('conversation_id', '=', id)
    .where('step_index', '=', step)
    .returning(['tenant_id', 'conversation_id', 'step_index', 'resolved_at'])
    .executeTakeFirst()
  if (!updated) throw new InputError('No matching unresolved dead letter.')
  return updated
}
