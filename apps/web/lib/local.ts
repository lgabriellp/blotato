import { PGlite } from '@electric-sql/pglite'
import { Kysely, PGliteDialect } from 'kysely'
import type { Database } from './database.ts'
import { migrate } from './migrate.ts'
import { connect } from './postgres.ts'
import { expireWaits } from './runtime.ts'
export async function openStudio(path?: string): Promise<Database> {
  const pglite = new PGlite(path)
  try {
    await pglite.transaction(migrate)
    const db: Database = new Kysely({ dialect: new PGliteDialect({ pglite }) })
    await expireWaits(db)
    return db
  } catch (error) {
    await pglite.close()
    throw error
  }
}

// Share one embedded database across Next's route modules and development reloads.
const runtime = globalThis as typeof globalThis & { studioDb?: Promise<Database> }
export function database() {
  runtime.studioDb ??= process.env.DATABASE_URL
    ? Promise.resolve(connect(process.env.DATABASE_URL))
    : openStudio(process.env.PGLITE_DIR || '.data')
  return runtime.studioDb
}
