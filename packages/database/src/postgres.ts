import { Kysely, PostgresDialect } from 'kysely'
import { Pool } from 'pg'
import type { Database } from './database.ts'

export function connect(connectionString: string): Database {
  return new Kysely({
    dialect: new PostgresDialect({ pool: new Pool({ connectionString, max: 4, connectionTimeoutMillis: 5000 }) }),
  })
}
