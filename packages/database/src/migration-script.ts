import { type QueryExecutorProvider, sql } from 'kysely'

// PGlite prepares one statement per query. Only pass bundled migration SQL here.
export function runScript(db: QueryExecutorProvider, script: string) {
  return sql.raw(`do $batch$ begin execute $script$${script}$script$; end $batch$`).execute(db)
}
