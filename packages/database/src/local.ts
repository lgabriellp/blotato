import { PGlite } from '@electric-sql/pglite'
import { Kysely, PGliteDialect } from 'kysely'
import { usingDatabase, withDatabase } from './connection.ts'
import type { Database } from './database.ts'
import { migrate } from './migrate.ts'
import { connect } from './postgres.ts'
import { expireWaits } from './runtime.ts'
export async function openConsole(path?: string): Promise<Database> {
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

export async function withLocalDatabase<T>(
  url: string | undefined,
  directory: string,
  run: (db: Database) => Promise<T>,
) {
  if (url) return withDatabase({ DATABASE_URL: url }, run)
  return usingDatabase(await openConsole(directory), run)
}

// The local API and its background jobs must share one PGlite instance.
let connection: Promise<Database> | undefined
export function database(url: string | undefined, directory: string | undefined) {
  if (!connection && url) connection = Promise.resolve(connect(url))
  connection ??= openConsole(directory || '.data')
  return connection
}
