import { type Automation, InputError, type Tenant, validate } from '@bloatato/contracts'
import { newAutomation, updateAutomation } from '@bloatato/domain/review'
import type { ColumnType, Generated, Kysely, Selectable } from 'kysely'
import { readConfig, type StoredConfig, upgradeInput } from './legacy.ts'
import { lockProfile, type RuntimeTables } from './runtime.ts'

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
export type Database = Kysely<RuntimeTables & { tenants: Profile; automations: StoredAutomation }>

function asAutomation(row: Selectable<StoredAutomation>): Automation {
  const { tenant_id, id, revision, draft_config, active_config, active_revision } = row
  return {
    tenant_id,
    id,
    revision,
    active_revision,
    draft_config: readConfig(draft_config),
    active_config: active_config ? readConfig(active_config) : null,
    enabled_at: row.enabled_at?.toISOString() ?? null,
    last_enabled_at: row.last_enabled_at?.toISOString() ?? null,
    approved_at: row.approved_at?.toISOString() ?? null,
    archived_at: row.archived_at?.toISOString() ?? null,
  }
}

export async function readConsole(db: Database) {
  const tenants = await db
    .selectFrom('tenants')
    .select(['tenant_id', 'name', 'handle', 'test'])
    .orderBy('test')
    .orderBy('name')
    .execute()
  const rows = await db.selectFrom('automations').selectAll().orderBy('id', 'desc').execute()
  return { tenants, automations: rows.map(asAutomation) }
}

export async function commit(db: Database, input: unknown) {
  const change = validate(upgradeInput(input))
  const tenant_id = change.tenant_id ?? crypto.randomUUID()
  let automationId: string | undefined
  try {
    if (change.type === 'tenant') {
      const { name, handle } = change
      if (change.tenant_id === undefined) {
        await db.insertInto('tenants').values({ tenant_id, name, handle }).execute()
      } else {
        const result = await db
          .updateTable('tenants')
          .set({ name, handle })
          .where('tenant_id', '=', tenant_id)
          .executeTakeFirst()
        if (!result.numUpdatedRows) throw new InputError('Profile no longer exists.')
      }
    } else if (change.type === 'removeTenant') {
      const result = await db
        .deleteFrom('tenants')
        .where('tenant_id', '=', tenant_id)
        .where('test', '=', false)
        .executeTakeFirst()
      if (!result.numDeletedRows) throw new InputError('Profile no longer exists.')
    } else if (change.type === 'automation' && !change.id) {
      const item = newAutomation(tenant_id, change.draft_config)
      await db.insertInto('automations').values(item).execute()
      automationId = item.id
    } else {
      const { id } = change
      if (!id) throw new InputError('Missing automation ID.')
      await db.transaction().execute(async (trx) => {
        await lockProfile(trx, tenant_id)
        const row = await trx
          .selectFrom('automations')
          .selectAll()
          .where('tenant_id', '=', tenant_id)
          .where('id', '=', id)
          .forUpdate()
          .executeTakeFirst()
        if (!row) throw new InputError('Automation no longer exists.')
        const next = updateAutomation(asAutomation(row), change)
        await trx
          .updateTable('automations')
          .set({
            ...next,
            draft_config: change.type === 'automation' ? next.draft_config : row.draft_config,
            active_config:
              next.active_config && (next.active_revision === next.revision ? row.draft_config : row.active_config),
          })
          .where('tenant_id', '=', tenant_id)
          .where('id', '=', id)
          .execute()
      })
      automationId = id
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      if (change.type === 'removeTenant' && (error.code === '23503' || error.code === '23001')) {
        throw new InputError('Profiles with automations cannot be deleted.')
      }
      if (error.code === '23505') throw new InputError('That Instagram account already has a profile.')
      if (error.code === '23503') throw new InputError('Profile no longer exists.')
    }
    throw error
  }
  return { ...(await readConsole(db)), tenant_id, automationId }
}
