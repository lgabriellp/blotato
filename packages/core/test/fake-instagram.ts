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

export function createFakeGraph(db: Kysely<Database>, tenantId: string, commenterId: string) {
  const request: typeof fetch = async (input, init) => {
    const req = new Request(input, init)
    expect(req.method).toBe('POST')
    expect(req.headers.get('authorization')).toBe('Bearer test-token')
    expect(req.headers.get('content-type')).toBe('application/json')
    const { origin, pathname } = new URL(req.url)
    expect(origin).toBe('https://graph.instagram.com')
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

  return {
    request,
    deliveries: () =>
      db
        .selectFrom('deliveries')
        .select(['id', 'path', 'body'])
        .where('tenant_id', '=', tenantId)
        .orderBy('id')
        .execute(),
  }
}
