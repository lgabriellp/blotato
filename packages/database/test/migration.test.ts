import { expect, test } from 'vitest'
import { migrationSession } from '../src/fixtures.ts'
import { migratePostgres } from '../src/migrate.ts'
import { sandboxTenant } from '../src/sandbox.ts'

test.concurrent('a failed admin migration rolls back before a retry and preserves existing profiles', async () => {
  const env = new TestEnv()

  await env.retryMigration()

  expect(env.getMigrationError()).toMatchObject({ message: expect.stringContaining('division by zero') })
  expect(env.getRolledBack()).toEqual([{ tenants: null, queues: null }])
  expect(env.getProfiles()).toEqual([
    { tenant_id: env.getTenant(), test: false },
    { tenant_id: sandboxTenant, test: true },
    { tenant_id: '9dc68b8c-44e6-4a47-84c1-4fac02345e3a', test: true },
  ])
})

class TestEnv {
  private retryMigrationResult!: Awaited<ReturnType<typeof retryMigration>>
  async retryMigration() {
    this.retryMigrationResult = await retryMigration()
  }
  getTenant = () => this.retryMigrationResult.tenant
  getMigrationError = () => this.retryMigrationResult.migrationError
  getRolledBack = () => this.retryMigrationResult.rolledBack
  getProfiles = () => this.retryMigrationResult.profiles
}

async function rejection(operation: Promise<unknown>) {
  try {
    await operation
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('Expected the operation to reject')
}

async function retryMigration() {
  const { pglite: db, query } = migrationSession()
  const tenant = crypto.randomUUID()
  try {
    const migrationError = await rejection(
      migratePostgres((statement) => {
        if (statement.includes('create table dead_letters')) return query('select 1/0')
        return query(statement)
      }),
    )
    const rolledBack = (
      await db.query("select to_regclass('public.tenants') as tenants, to_regclass('pgmq.meta') as queues")
    ).rows
    await migratePostgres(query)
    await db.query("insert into tenants(tenant_id,name,handle) values ($1,'North','north')", [tenant])
    await migratePostgres(query)
    const profiles = (await db.query('select tenant_id, test from tenants order by test, tenant_id')).rows

    return { tenant, migrationError, rolledBack, profiles }
  } finally {
    await db.close()
  }
}
