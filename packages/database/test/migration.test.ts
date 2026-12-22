import { random } from '@bloatato/testing/random'
import { expect, test } from 'vitest'
import { sandboxTenant } from '../src/sandbox.ts'
import { TestEnv } from './migration.test-env.ts'

test.concurrent('a failed admin migration rolls back before a retry and preserves existing profiles', async () => {
  const env = new TestEnv()

  env.setupDatabase()
  await env.migrateWithFailure({ statement: 'create table dead_letters' })

  expect(env.getMigrationError()).toMatchObject({ message: expect.stringContaining('division by zero') })
  expect(await env.getTables()).toEqual([{ tenants: null, queues: null }])
  await env.migrate()
  const tenantId = random.id()
  await env.insertProfile({ tenantId, handle: random.username() })
  await env.migrate()
  expect(await env.getProfiles()).toEqual([
    { tenant_id: tenantId, test: false },
    { tenant_id: sandboxTenant, test: true },
    { tenant_id: '9dc68b8c-44e6-4a47-84c1-4fac02345e3a', test: true },
  ])
})
