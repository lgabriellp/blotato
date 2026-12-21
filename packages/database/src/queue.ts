import type { InstagramEvent } from '@bloatato/instagram'
import { sql } from 'kysely'
import type { Database } from './database.ts'

export type InboxContext = {
  tenant_id: string
  active_id?: string
  prompt?: { execution_id: string; step_index: number }
}

type Entry = {
  inbox: InboxContext & { event: InstagramEvent }
  outbox: { tenant_id: string; execution_id: string; step_index: number; attempts: number }
}
type Queue = keyof Entry

export async function publish<Q extends Queue>(db: Database, queue: Q, message: Entry[Q], delay = 0) {
  await sql`select pgmq.send(${queue}::text, ${JSON.stringify(message)}::jsonb, ${delay}::integer)`.execute(db)
}

export async function read<Q extends Queue>(db: Database, queue: Q, tenant_id?: string) {
  const filter = tenant_id ? { tenant_id } : {}
  const { rows } = await sql<{
    id: string
    message: Entry[Q]
  }>`select msg_id::text as id, message from pgmq.read(${queue}::text,30,1,${JSON.stringify(filter)}::jsonb)`.execute(
    db,
  )
  return rows[0]
}

export async function ack(db: Database, queue: Queue, id: string) {
  await sql`select pgmq.delete(${queue}::text,${id}::bigint)`.execute(db)
}

// Include delayed and leased messages. An empty read only means nothing is visible yet.
export async function pendingJobs(db: Database, tenant_id: string) {
  const { rows } = await sql<{ pending: number }>`select (
    (select count(*) from pgmq.q_inbox where message->>'tenant_id' = ${tenant_id}) +
    (select count(*) from pgmq.q_outbox where message->>'tenant_id' = ${tenant_id})
  )::int as pending`.execute(db)
  return rows[0].pending
}
