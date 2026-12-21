import type { Database } from '@bloatato/database'
import { PGlite } from '@electric-sql/pglite'
import { Kysely, PGliteDialect } from 'kysely'

export function migrationSession() {
  const pglite = new PGlite()
  const db: Database = new Kysely({ dialect: new PGliteDialect({ pglite }) })
  const query = async <T>(statement: string) => {
    if (statement.startsWith('select')) return pglite.query<T>(statement)
    await pglite.exec(statement)
    return { rows: [] }
  }
  return { pglite, db, query }
}
