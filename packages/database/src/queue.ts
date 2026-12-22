import { entityId } from '@bloatato/contracts'
import { type InstagramEvent, instagramEvent } from '@bloatato/instagram/webhooks'
import { sql } from 'kysely'
import { z } from 'zod'
import type { Database, Transaction } from './database.ts'

export const inboxMessage = z.object({
  tenant_id: entityId,
  active_conversation_id: entityId.optional(),
  prompt: z.object({ conversation_id: entityId, step_index: z.int().nonnegative() }).optional(),
  event: instagramEvent,
})
export type InboxContext = Omit<z.infer<typeof inboxMessage>, 'event'>

type Entry = {
  inbox: z.infer<typeof inboxMessage>
  outbox: { tenant_id: string; conversation_id: string; step_index: number; attempts: number }
}
type Queue = keyof Entry

export async function publish<Q extends Queue>(
  db: Database,
  queue: Q,
  message: Entry[Q],
  delay = 0,
  trx?: Transaction,
) {
  await sql`select pgmq.send(${queue}::text, ${JSON.stringify(message)}::jsonb, ${delay}::integer)`.execute(trx ?? db)
}

export async function read<Q extends Queue>(db: Database, queue: Q, tenant_id?: string, trx?: Transaction) {
  const filter: { tenant_id?: string } = {}
  if (tenant_id) filter.tenant_id = tenant_id
  const { rows } = await sql<{
    id: string
    message: Entry[Q]
  }>`select msg_id::text as id, message from pgmq.read(${queue}::text,30,1,${JSON.stringify(filter)}::jsonb)`.execute(
    trx ?? db,
  )
  return rows[0]
}

export async function ack(db: Database, queue: Queue, id: string, trx?: Transaction) {
  await sql`select pgmq.delete(${queue}::text,${id}::bigint)`.execute(trx ?? db)
}

export async function archiveInbox(db: Database, id: string, trx?: Transaction) {
  await sql`select pgmq.archive('inbox', ${id}::bigint)`.execute(trx ?? db)
}

// Include delayed and leased messages. An empty read only means nothing is visible yet.
export async function pendingJobs(db: Database, tenant_id: string) {
  const { rows } = await sql<{ pending: number }>`select (
    (select count(*) from pgmq.q_inbox where message->>'tenant_id' = ${tenant_id}) +
    (select count(*) from pgmq.q_outbox where message->>'tenant_id' = ${tenant_id})
  )::int as pending`.execute(db)
  return rows[0].pending
}

export async function queuesReady(db: Database) {
  const { rows } = await sql<{ ready: boolean }>`select to_regclass('public.dead_letters') is not null
 and (select count(*) from pgmq.meta where queue_name in ('inbox','outbox'))=2 as ready`.execute(db)
  return rows[0].ready
}

export async function enqueueEvents(db: Database, events: InstagramEvent[]) {
  if (!events.length) return 0
  // Capture ownership at enqueue time and retain delivery order across the joins.
  const { rows } = await sql<{ accepted: number }>`
    with batch as (
      select array_agg(
        jsonb_build_object('tenant_id', t.tenant_id, 'event', e.event) ||
        case when c.id is null then '{}'::jsonb else jsonb_build_object('active_conversation_id', c.id) end
        order by e.position
      ) as messages
      from jsonb_array_elements(${JSON.stringify(events)}::jsonb) with ordinality as e(event, position)
      join tenants t on t.instagram_account_id = e.event->>'accountId' and not t.test
      left join conversations c on c.tenant_id = t.tenant_id and c.contact_id = e.event->>'contactId'
        and c.finished_at is null and (c.expires_at is null or c.expires_at > statement_timestamp())
      having count(*) > 0
    )
    select count(*)::int as accepted from batch
    cross join lateral pgmq.send_batch('inbox', batch.messages)
  `.execute(db)
  return rows[0].accepted
}
