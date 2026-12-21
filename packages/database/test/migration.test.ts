import { expect, test } from 'vitest'
import { migrationSession } from '../src/fixtures.ts'
import { migratePostgres } from '../src/migrate.ts'
import { sandboxTenant } from '../src/sandbox.ts'

test.concurrent('a failed admin migration rolls back before a retry and preserves existing profiles', async () => {
  const { pglite: db, query } = migrationSession()
  const tenant = crypto.randomUUID()
  try {
    await expect(
      migratePostgres((statement) => {
        if (statement.includes('create table dead_letters')) return query('select 1/0')
        return query(statement)
      }),
    ).rejects.toThrow('division by zero')
    expect(
      (await db.query("select to_regclass('public.tenants') as tenants, to_regclass('pgmq.meta') as queues")).rows,
    ).toEqual([{ tenants: null, queues: null }])
    await migratePostgres(query)
    await db.query("insert into tenants(tenant_id,name,handle) values ($1,'North','north')", [tenant])
    await migratePostgres(query)
    expect((await db.query('select tenant_id, test from tenants order by test, tenant_id')).rows).toEqual([
      { tenant_id: tenant, test: false },
      { tenant_id: sandboxTenant, test: true },
      { tenant_id: '9dc68b8c-44e6-4a47-84c1-4fac02345e3a', test: true },
    ])
  } finally {
    await db.close()
  }
})
