import { readFile } from 'node:fs/promises'
import { durableQueues, executionGuard, historyChecks, normalizeData, schema, singleConversation } from './schema.ts'

type MigrationSession = { query<T>(sql: string): Promise<{ rows: T[] }>; exec(sql: string): Promise<unknown> }

export async function migratePostgres(query: MigrationSession['query']) {
  await query('begin')
  try {
    await migrate({ query, exec: query })
    // Provision only on PostgreSQL deployments. Never convert an existing live profile.
    await query(`insert into tenants (tenant_id, name, handle, instagram_account_id, test)
      values ('9dc68b8c-44e6-4a47-84c1-4fac02345e3a', 'Smoke test', 'bloatato.smoke', 'test:smoke', true)
      on conflict (tenant_id) do nothing`)
    const { rows } = await query(`select tenant_id from tenants where tenant_id = '9dc68b8c-44e6-4a47-84c1-4fac02345e3a'
      and test and instagram_account_id = 'test:smoke'`)
    if (!rows.length) throw new Error('The smoke profile ID is already in use.')
    await query('commit')
  } catch (error) {
    await query('rollback')
    throw error
  }
}

export async function migrate(trx: MigrationSession) {
  await trx.exec('set local search_path = public')
  await trx.exec('select pg_advisory_xact_lock(45261988)')
  const { rows } = await trx.query<{
    column_name: string
    table_name: string
  }>(`select column_name, table_name from information_schema.columns
        where table_schema='public' and (table_name, column_name) in (
          ('tenants','test'), ('automations','archived_at'), ('automations','draft_config'), ('executions','external_id'),
          ('interactions','external_id'), ('interactions','denied_reason'), ('actions','history_checked_at'), ('executions','reply_days'),
          ('executions','last_comment_id')
        )`)
  const existing = new Set(rows.map((row) => row.table_name))
  for (const table of ['executions', 'interactions']) {
    if (rows.some((r) => r.table_name === table && r.column_name === 'external_id')) {
      await trx.exec(`alter table ${table} rename column external_id to event_id`)
    }
  }
  if (!existing.has('automations')) await trx.exec(schema)
  const normalized = rows.some((row) => row.column_name === 'draft_config')
  if (!normalized) await trx.exec(normalizeData)
  if (!rows.some((r) => r.column_name === 'last_comment_id'))
    await trx.exec('alter table executions add column last_comment_id text')
  const needsQueues = !rows.some((r) => r.column_name === 'reply_days')
  if (needsQueues)
    await trx.exec(
      'alter table executions add column reply_days integer not null default 7 check (reply_days between 1 and 365);',
    )
  if (!normalized || rows.some((r) => r.column_name === 'external_id') || needsQueues) await trx.exec(executionGuard)
  if (!rows.some((r) => r.column_name === 'denied_reason')) await trx.exec(singleConversation)
  if (!existing.has('actions')) await trx.exec(historyChecks)
  if (needsQueues) {
    const installed = await trx.query<{ ready: boolean }>(
      "select to_regprocedure('pgmq.create(text)') is not null as ready",
    )
    if (!installed.rows[0].ready) {
      await trx.exec(await readFile(new URL('../vendor/pgmq/pgmq.sql', import.meta.url), 'utf8'))
      await trx.exec('set local search_path=public')
    }
    await trx.exec(durableQueues)
  }
  if (!rows.some((r) => r.column_name === 'test'))
    await trx.exec('alter table tenants add column test boolean not null default false')
}
