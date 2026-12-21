import { PGlite } from '@electric-sql/pglite'
import { type GeneratedAlways, Kysely, PGliteDialect, sql } from 'kysely'
import { expect } from 'vitest'

interface Database {
  deliveries: {
    id: GeneratedAlways<number>
    tenant_id: string
    path: string
    body: Record<string, unknown>
  }
}

export async function createGraphDatabase() {
  const db = new Kysely<Database>({ dialect: new PGliteDialect({ pglite: new PGlite() }) })
  await db.schema
    .createTable('deliveries')
    .temporary()
    .addColumn('id', 'integer', (col) => col.generatedAlwaysAsIdentity().primaryKey())
    .addColumn('tenant_id', 'uuid', (col) => col.notNull())
    .addColumn('path', 'text', (col) => col.notNull())
    .addColumn('body', 'jsonb', (col) => col.notNull())
    .execute()
  await db.schema
    .createIndex('one_private_reply')
    .unique()
    .on('deliveries')
    .column('tenant_id')
    .column('path')
    .expression(sql`(body->'recipient'->>'comment_id')`)
    .execute()
  return db
}

export function createFakeGraph(
  db: Kysely<Database>,
  tenantId: string,
  commenterId: string,
  { accountId = 'shop', sentAt = new Date() } = {},
) {
  const deliveries = () =>
    db.selectFrom('deliveries').select(['id', 'path', 'body']).where('tenant_id', '=', tenantId).orderBy('id').execute()

  // One follower and a fixed delivery time per scenario. Read only accepted POSTs.
  async function history({ pathname, searchParams }: URL) {
    const rows = await deliveries()
    const from = { id: accountId }
    if (pathname.endsWith('/replies')) {
      const data = rows
        .filter((row) => row.path === pathname)
        .map(({ id, body }) => ({ id: String(id), from, text: body.message, timestamp: sentAt }))
      return Response.json({ data })
    }
    const messages = rows
      .filter((row) => row.path === `/v27.0/${accountId}/messages`)
      .map(({ id, body }) => {
        const recipient = body.recipient as { id?: string; comment_id?: string }
        const to = { data: [{ id: recipient.comment_id ? commenterId : recipient.id }] }
        return { id: String(id), created_time: sentAt, from, to, message: (body.message as { text: string }).text }
      })
      .filter((row) => row.to.data[0].id === commenterId)
      .reverse()
    if (pathname === '/v27.0/me/conversations') {
      const found = messages.length && searchParams.get('user_id') === commenterId
      return Response.json({ data: found ? [{ id: 'thread' }] : [] })
    }
    if (pathname === '/v27.0/thread') {
      const data = messages.map(({ id, created_time }) => ({ id, created_time }))
      return Response.json({ id: 'thread', messages: { data } })
    }
    const message = messages.find(({ id }) => pathname === `/v27.0/${id}`)
    return message ? Response.json(message) : new Response(null, { status: 404 })
  }

  const request: typeof fetch = async (input, init) => {
    const req = new Request(input, init)
    expect(req.headers.get('authorization')).toBe('Bearer test-token')
    expect(req.headers.get('content-type')).toBe('application/json')
    const url = new URL(req.url)
    const { origin, pathname } = url
    expect(origin).toBe('https://graph.instagram.com')
    if (req.method === 'GET') return history(url)
    expect(req.method).toBe('POST')
    const body = await req.json()
    const delivery = await db
      .insertInto('deliveries')
      .values({ tenant_id: tenantId, path: pathname, body })
      .onConflict((conflict) => conflict.doNothing())
      .returning('id')
      .executeTakeFirst()
    if (!delivery) return Response.json({ error: { code: 10 } }, { status: 400 })
    const id = String(delivery.id)
    return Response.json(
      pathname.endsWith('/replies') ? { id } : { message_id: id, recipient_id: body.recipient.id ?? commenterId },
    )
  }

  return { request, deliveries }
}
