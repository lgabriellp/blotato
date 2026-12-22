import { Transaction as KyselyTransaction } from 'kysely'
import type { Database, Transaction } from './database.ts'

// Queue consumers commit the acknowledgement in the same transaction as the transition.
export function atomic<T>(db: Database, work: (trx: Transaction) => Promise<T>, trx?: Transaction) {
  const connection = trx ?? db
  if (connection instanceof KyselyTransaction) return work(connection)
  return connection.transaction().execute(work)
}
