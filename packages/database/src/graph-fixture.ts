import { PGlite } from '@electric-sql/pglite'
import { type GeneratedAlways, Kysely, PGliteDialect, sql } from 'kysely'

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
  await createDeliveries(db)
  await indexPrivateReplies(db)
  return {
    destroy: () => db.destroy(),
    deliveries(tenantId: string) {
      return db
        .selectFrom('deliveries')
        .select(['id', 'path', 'body'])
        .where('tenant_id', '=', tenantId)
        .orderBy('id')
        .execute()
    },
    record(tenant_id: string, path: string, body: Record<string, unknown>) {
      return db
        .insertInto('deliveries')
        .values({ tenant_id, path, body })
        .onConflict((conflict) => conflict.doNothing())
        .returning('id')
        .executeTakeFirst()
    },
  }
}

function createDeliveries(db: Kysely<Database>) {
  return db.schema
    .createTable('deliveries')
    .temporary()
    .addColumn('id', 'integer', (col) => col.generatedAlwaysAsIdentity().primaryKey())
    .addColumn('tenant_id', 'uuid', (col) => col.notNull())
    .addColumn('path', 'text', (col) => col.notNull())
    .addColumn('body', 'jsonb', (col) => col.notNull())
    .execute()
}

function indexPrivateReplies(db: Kysely<Database>) {
  return db.schema
    .createIndex('one_private_reply')
    .unique()
    .on('deliveries')
    .column('tenant_id')
    .column('path')
    .expression(sql`(body->'recipient'->>'comment_id')`)
    .execute()
}
