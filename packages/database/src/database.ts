import { type Automation, type Change, InputError, type Tenant, validate } from '@bloatato/contracts'
import { newAutomation, updateAutomation } from '@bloatato/domain/review'
import type { ColumnType, Generated, Kysely, Transaction as KyselyTransaction, Selectable } from 'kysely'
import { readConfig, type StoredConfig, upgradeInput } from './legacy.ts'
import { lockProfile, type RuntimeTables } from './runtime.ts'
import { type SandboxEvent, type SandboxSession, sandboxTenant } from './sandbox.ts'
import { atomic } from './transaction.ts'

export type Audit = { created_at: Generated<Date>; updated_at: Generated<Date> }
type LifecycleDate = ColumnType<Date | null, string | null | undefined, string | null>
type StoredAutomation = Audit &
  Pick<Automation, 'id' | 'tenant_id' | 'revision'> & {
    draft_config: StoredConfig
    active_revision: number | null
    active_config: StoredConfig | null
    enabled_at: LifecycleDate
    last_enabled_at: LifecycleDate
    approved_at: LifecycleDate
    archived_at: LifecycleDate
  }
type Profile = Omit<Tenant, 'test'> &
  Audit & {
    test: ColumnType<boolean, boolean | undefined, never>
    instagram_account_id: Generated<string | null>
  }
type Tables = RuntimeTables & {
  tenants: Profile
  automations: StoredAutomation
  sandbox_sessions: SandboxSession
  sandbox_events: SandboxEvent
  sandbox_results: SandboxEvent & { outcome: RuntimeTables['interactions']['outcome'] }
}
export type Database = Kysely<Tables>
export type Transaction = KyselyTransaction<Tables>

function asAutomation(row: Selectable<StoredAutomation>): Automation {
  const { tenant_id, id, revision, draft_config, active_config, active_revision } = row
  return {
    tenant_id,
    id,
    revision,
    active_revision,
    draft_config: readConfig(draft_config),
    active_config: active_config && readConfig(active_config),
    enabled_at: row.enabled_at?.toISOString() ?? null,
    last_enabled_at: row.last_enabled_at?.toISOString() ?? null,
    approved_at: row.approved_at?.toISOString() ?? null,
    archived_at: row.archived_at?.toISOString() ?? null,
  }
}

function listTenants(db: Database) {
  return db
    .selectFrom('tenants')
    .select(['tenant_id', 'name', 'handle', 'test'])
    .where('tenant_id', '!=', sandboxTenant)
    .orderBy('test')
    .orderBy('name')
    .execute()
}

function listAutomations(db: Database) {
  return db
    .selectFrom('automations')
    .selectAll()
    .where('tenant_id', '!=', sandboxTenant)
    .orderBy('id', 'desc')
    .execute()
}

export async function readConsole(db: Database) {
  const tenants = await listTenants(db)
  const rows = await listAutomations(db)
  return { tenants, automations: rows.map(asAutomation) }
}

function storedDraft(row: Selectable<StoredAutomation>, next: Automation, change: Change) {
  if (change.type === 'automation') return next.draft_config
  return row.draft_config
}

function storedActive(row: Selectable<StoredAutomation>, next: Automation) {
  if (!next.active_config) return null
  if (next.active_revision === next.revision) return row.draft_config
  return row.active_config
}

function insertTenant(db: Database, tenant_id: string, name: string, handle: string) {
  return db.insertInto('tenants').values({ tenant_id, name, handle }).execute()
}

function updateTenant(db: Database, tenant_id: string, name: string, handle: string) {
  return db.updateTable('tenants').set({ name, handle }).where('tenant_id', '=', tenant_id).executeTakeFirst()
}

function deleteTenant(db: Database, tenant_id: string) {
  return db.deleteFrom('tenants').where('tenant_id', '=', tenant_id).where('test', '=', false).executeTakeFirst()
}

function insertAutomation(db: Database, item: ReturnType<typeof newAutomation>) {
  return db.insertInto('automations').values(item).execute()
}

function lockAutomation(db: Database, tenant_id: string, id: string, trx?: Transaction) {
  return (trx ?? db)
    .selectFrom('automations')
    .selectAll()
    .where('tenant_id', '=', tenant_id)
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst()
}

function saveAutomation(
  db: Database,
  row: Selectable<StoredAutomation>,
  next: Automation,
  change: Change,
  trx?: Transaction,
) {
  const { tenant_id, id } = row
  return (trx ?? db)
    .updateTable('automations')
    .set({ ...next, draft_config: storedDraft(row, next, change), active_config: storedActive(row, next) })
    .where('tenant_id', '=', tenant_id)
    .where('id', '=', id)
    .execute()
}

async function applyChange(db: Database, tenant_id: string, change: Change) {
  if (change.type === 'tenant') {
    const { name, handle } = change
    if (change.tenant_id === undefined) {
      await insertTenant(db, tenant_id, name, handle)
      return
    }
    const result = await updateTenant(db, tenant_id, name, handle)
    if (!result.numUpdatedRows) throw new InputError('Profile no longer exists.')
    return
  }
  if (change.type === 'removeTenant') {
    const result = await deleteTenant(db, tenant_id)
    if (!result.numDeletedRows) throw new InputError('Profile no longer exists.')
    return
  }
  if (change.type === 'automation' && !change.id) {
    const item = newAutomation(tenant_id, change.draft_config)
    await insertAutomation(db, item)
    return item.id
  }
  const { id } = change
  if (!id) throw new InputError('Missing automation ID.')
  await atomic(db, async (trx) => {
    await lockProfile(db, tenant_id, trx)
    const row = await lockAutomation(db, tenant_id, id, trx)
    if (!row) throw new InputError('Automation no longer exists.')
    const next = updateAutomation(asAutomation(row), change)
    await saveAutomation(db, row, next, change, trx)
  })
  return id
}

export async function commit(db: Database, input: unknown) {
  const change = validate(upgradeInput(input))
  const tenant_id = change.tenant_id ?? crypto.randomUUID()
  if (tenant_id.toLowerCase() === sandboxTenant) throw new InputError('This profile is reserved for testing.')
  const automationId = await applyChange(db, tenant_id, change).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error) {
      if (change.type === 'removeTenant' && (error.code === '23503' || error.code === '23001')) {
        throw new InputError('Profiles with automations cannot be deleted.')
      }
      if (error.code === '23505') throw new InputError('That Instagram account already has a profile.')
      if (error.code === '23503') throw new InputError('Profile no longer exists.')
    }
    throw error
  })
  return { ...(await readConsole(db)), tenant_id, automationId }
}
