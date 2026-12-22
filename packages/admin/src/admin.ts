import { resolve } from 'node:path'
import { InputError } from '@bloatato/contracts'
import { listProfiles, migrateDatabase, openDeadLetters, resolveDeadLetter } from '@bloatato/database/admin'
import { withLocalDatabase } from '@bloatato/database/local'
import { linkInstagramAccount } from '@bloatato/database/runtime'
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
      'Usage: pnpm admin migrate [--runtime-roles] | profiles | link PROFILE ACCOUNT | dead-letters PROFILE | resolve PROFILE CONVERSATION STEP',
    )
  const [action, tenant, id, step] = parsed.data
  const connectionString = process.env.DATABASE_URL
  if (action === 'migrate') {
    if (!connectionString) throw new InputError('Set DATABASE_URL to the direct PostgreSQL connection URL.')
    await migrateDatabase(connectionString, tenant === '--runtime-roles')
    return { status: 'migrated' }
  }
  const directory = resolve(import.meta.dirname, '../../../apps/api', process.env.PGLITE_DIR || '.data')
  return withLocalDatabase(connectionString, directory, async (db) => {
    if (action === 'profiles') return listProfiles(db)
    if (action === 'link') {
      await linkInstagramAccount(db, tenant, id)
      return { tenant_id: tenant, instagram_account_id: id }
    }

    if (action === 'dead-letters') return openDeadLetters(db, tenant)
    return resolveDeadLetter(db, tenant, id, step)
  })
}

function reportError(error: unknown) {
  if (!(error instanceof Error)) return console.error('Admin command failed.')
  const code = 'code' in error && error.code
  if (error instanceof InputError || code === 'P0001') return console.error(error.message)
  if (code === '23505' && process.argv[2] === 'link')
    return console.error('This account is already linked to another profile.')
  console.error('Admin command failed.', code || error.name)
}

try {
  console.log(JSON.stringify(await run()))
} catch (error) {
  reportError(error)
  process.exitCode = 1
}
