import type { Database } from '../lib/database'
import { connect } from '../lib/postgres'

export type Env = { DB?: { connectionString: string }; DATABASE_URL?: string }
export async function withDatabase<T>(env: Env, fn: (db: Database) => Promise<T>) {
  const url = env.DB?.connectionString || env.DATABASE_URL
  if (!url) throw new Error('Missing PostgreSQL connection')
  const db = connect(url)
  try {
    return await fn(db)
  } finally {
    await db.destroy()
  }
}
