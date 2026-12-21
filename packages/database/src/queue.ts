import type { InstagramEvent } from '@bloatato/instagram'
import { sql } from 'kysely'
import type { Database, Transaction } from './database.ts'
import { atomic } from './transaction.ts'

export type InboxContext = {
  tenant_id: string
  active_conversation_id?: string
  prompt?: { conversation_id: string; step_index: number }
}

type Entry = {
  inbox: InboxContext & { event: InstagramEvent }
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

export function enqueueEvents(db: Database, events: InstagramEvent[]) {
  return atomic(db, async (trx) => {
    const profiles = await trx
      .selectFrom('tenants')
      .select(['tenant_id', 'instagram_account_id'])
      .where('test', '=', false)
      .where('instagram_account_id', 'in', [...new Set(events.map((e) => e.accountId))])
      .execute()
    const ids = new Map(profiles.map((t) => [t.instagram_account_id, t.tenant_id]))
    let accepted = 0
    for (const event of events) {
      const tenant_id = ids.get(event.accountId)
      if (!tenant_id) continue
      // Preserve ownership if a queue delay outlasts this conversation.
      const active = await trx
        .selectFrom('conversations')
        .select('id')
        .where('tenant_id', '=', tenant_id)
        .where('contact_id', '=', event.contactId)
        .where('finished_at', 'is', null)
        .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', sql<Date>`statement_timestamp()`)]))
        .executeTakeFirst()
      await publish(db, 'inbox', { tenant_id, event, active_conversation_id: active?.id }, 0, trx)
      accepted++
    }
    return accepted
  })
}
