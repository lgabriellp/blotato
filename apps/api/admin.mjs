import { InputError } from '@bloatato/contracts'
import { openConsole } from '@bloatato/database/local'
import { migratePostgres } from '@bloatato/database/migrate'
import { connect } from '@bloatato/database/postgres'
import { linkInstagramAccount } from '@bloatato/database/runtime'
import { sql } from 'kysely'
import { Client } from 'pg'
import { z } from 'zod'

const command = z.union([
  z.tuple([z.literal('migrate')]),
  z.tuple([z.literal('migrate'), z.literal('--runtime-roles')]),
  z.tuple([z.literal('profiles')]),
  z.tuple([z.literal('link'), z.guid(), z.string().regex(/^[1-9]\d*$/)]),
  z.tuple([z.literal('dead-letters'), z.guid()]),
  z.tuple([
    z.literal('resolve'),
    z.guid(),
    z.guid(),
    z.string().regex(/^\d+$/).transform(Number).pipe(z.int32().positive()),
  ]),
])

async function run() {
  const parsed = command.safeParse(process.argv.slice(2))
  if (!parsed.success)
    throw new InputError(
      'Usage: pnpm admin migrate [--runtime-roles] | profiles | link PROFILE ACCOUNT | dead-letters PROFILE | resolve PROFILE EXECUTION STEP',
    )
  const [action, tenant, id, step] = parsed.data
  const connectionString = process.env.DATABASE_URL
  if (action === 'migrate') {
    if (!connectionString) throw new InputError('Set DATABASE_URL to the direct PostgreSQL connection URL.')
    const client = new Client({ connectionString })
    try {
      await client.connect()
      await migratePostgres((query) => client.query(query), tenant === '--runtime-roles')
      return { status: 'migrated' }
    } finally {
      await client.end()
    }
  }
  const db = connectionString ? connect(connectionString) : await openConsole(process.env.PGLITE_DIR || '.data')
  try {
    if (action === 'profiles') {
      return await db
        .selectFrom('tenants')
        .select(['tenant_id', 'handle', 'instagram_account_id', 'test'])
        .orderBy('handle')
        .execute()
    }
    if (action === 'link') {
      await linkInstagramAccount(db, tenant, id)
      return { tenant_id: tenant, instagram_account_id: id }
    }

    const open = sql`tenant_id = ${tenant} and resolved_at is null and reason = 'transient_retries_exhausted'
      and exists (select from actions a where (a.tenant_id,a.execution_id,a.step_index,a.attempts) =
        (dead_letters.tenant_id,dead_letters.execution_id,dead_letters.step_index,dead_letters.attempts)
        and a.status='failed')`
    if (action === 'dead-letters') {
      return await db.selectFrom('dead_letters').selectAll().where(open).orderBy('created_at').execute()
    }
    const updated = await db
      .updateTable('dead_letters')
      .set({ resolved_at: sql`statement_timestamp()` })
      .where(open)
      .where('execution_id', '=', id)
      .where('step_index', '=', step)
      .returning(['tenant_id', 'execution_id', 'step_index', 'resolved_at'])
      .executeTakeFirst()
    if (!updated) throw new InputError('No matching unresolved dead letter.')
    return updated
  } finally {
    await db.destroy()
  }
}

function reportError(error) {
  if (error instanceof InputError || error.code === 'P0001') return console.error(error.message)
  if (error.code === '23505' && process.argv[2] === 'link')
    return console.error('This account is already linked to another profile.')
  console.error('Admin command failed.', error.code ?? error.name)
}

try {
  console.log(JSON.stringify(await run()))
} catch (error) {
  reportError(error)
  process.exitCode = 1
}
