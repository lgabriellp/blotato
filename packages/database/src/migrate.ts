import { readFile } from 'node:fs/promises'
import { sandboxAccount, sandboxTenant } from './sandbox.ts'
import { conversationGuard, durableQueues, historyChecks, normalizeData, schema, singleConversation } from './schema.ts'

type MigrationSession = {
  query<T extends Record<string, unknown>>(sql: string): Promise<{ rows: T[] }>
  exec(sql: string): Promise<unknown>
}

export async function migratePostgres(query: MigrationSession['query'], runtimeRoles = false) {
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
    if (runtimeRoles)
      await query(`
      grant usage on schema public to console, api, worker;
      grant select, insert (tenant_id, name, handle), update (name, handle), delete on tenants to console;
      grant select, insert, update on automations to console;
      -- Disabling an automation cancels conversations and pending actions through triggers.
      grant select, update (status, expires_at) on conversations to console;
      grant select, update (status) on actions to console;

      grant select, insert on sandbox_sessions, sandbox_events to console;
      grant select on sandbox_results to console;
      grant select, update (queued) on sandbox_events to api;
      grant usage on schema pgmq to api, worker;
      grant select on tenants, conversations, pgmq.meta to api;
      grant insert, select (msg_id) on pgmq.q_inbox to api;
      grant usage on sequence pgmq.q_inbox_msg_id_seq to api;

      -- Row locks on profiles require UPDATE on at least one column.
      grant select, update (updated_at) on tenants to worker;
      grant select on automations to worker;
      grant select, insert, update on conversations, interactions, actions, dead_letters to worker;
      grant select, insert, update, delete on pgmq.q_inbox, pgmq.q_outbox to worker;
      grant insert, select (msg_id) on pgmq.a_inbox to worker;
      grant usage on sequence pgmq.q_inbox_msg_id_seq, pgmq.q_outbox_msg_id_seq to worker;
    `)
    await query('commit')
  } catch (error) {
    await query('rollback')
    throw error
  }
}

export async function migrate(session: MigrationSession) {
  await session.exec('set local search_path = public')
  await session.exec('select pg_advisory_xact_lock(45261988)')
  const { rows } = await session.query<{
    column_name: string
    table_name: string
  }>(`select column_name, table_name from information_schema.columns
        where table_schema='public' and (table_name, column_name) in (
          ('tenants','test'), ('automations','archived_at'), ('automations','draft_config'), ('conversations','external_id'),
          ('interactions','external_id'), ('interactions','denied_reason'), ('actions','history_checked_at'), ('conversations','reply_days'),
          ('conversations','last_comment_id')
        )`)
  const existing = new Set(rows.map((row) => row.table_name))
  for (const table of ['conversations', 'interactions']) {
    if (rows.some((r) => r.table_name === table && r.column_name === 'external_id')) {
      await session.exec(`alter table ${table} rename column external_id to event_id`)
    }
  }
  if (!existing.has('automations')) await session.exec(schema)
  const normalized = rows.some((row) => row.column_name === 'draft_config')
  if (!normalized) await session.exec(normalizeData)
  if (!rows.some((r) => r.column_name === 'last_comment_id'))
    await session.exec('alter table conversations add column last_comment_id text')
  const needsQueues = !rows.some((r) => r.column_name === 'reply_days')
  if (needsQueues)
    await session.exec(
      'alter table conversations add column reply_days integer not null default 7 check (reply_days between 1 and 365);',
    )
  await session.exec(`
    create table if not exists sandbox_sessions (
      id uuid primary key, tenant_id uuid not null, automation_id uuid not null, revision integer not null,
      username text not null,
      created_at timestamptz not null default statement_timestamp(),
      updated_at timestamptz not null default statement_timestamp(),
      foreign key (tenant_id, automation_id) references automations
    );
    create index if not exists sandbox_history on sandbox_sessions (tenant_id);
    alter table conversations add column if not exists sandbox_session_id uuid unique references sandbox_sessions
      check ((tenant_id='${sandboxTenant}') = (sandbox_session_id is not null)
        and (sandbox_session_id is null or sandbox_session_id=automation_id));
  `)
  if (!normalized || rows.some((r) => r.column_name === 'external_id') || needsQueues)
    await session.exec(conversationGuard)
  if (!rows.some((r) => r.column_name === 'denied_reason')) await session.exec(singleConversation)
  if (!existing.has('actions')) await session.exec(historyChecks)
  if (needsQueues) {
    const installed = await session.query<{ ready: boolean }>(
      "select to_regprocedure('pgmq.create(text)') is not null as ready",
    )
    if (!installed.rows[0].ready) {
      await session.exec(await readFile(new URL('../vendor/pgmq/pgmq.sql', import.meta.url), 'utf8'))
      await session.exec('set local search_path=public')
    }
    await session.exec(durableQueues)
  }
  if (!rows.some((r) => r.column_name === 'test'))
    await session.exec('alter table tenants add column test boolean not null default false')
  await session.exec(`
    insert into tenants (tenant_id, name, handle, instagram_account_id, test)
    values ('${sandboxTenant}', 'Sandbox', 'internal:sandbox', '${sandboxAccount}', true)
    on conflict (tenant_id) do nothing;
    do $$ begin
      if not exists (select from tenants where tenant_id='${sandboxTenant}' and test and instagram_account_id='${sandboxAccount}')
        then raise exception 'Sandbox profile is already in use'; end if;
    end $$;
    create table if not exists sandbox_events (
      event_id uuid primary key, session_id uuid not null references sandbox_sessions,
      step_index integer not null, type text not null, queued boolean not null default false,
      created_at timestamptz not null default statement_timestamp(),
      updated_at timestamptz not null default statement_timestamp()
    );
    alter table sandbox_events add column if not exists message_hash text;
    create index if not exists sandbox_attempts on sandbox_events (session_id, created_at);
    create index if not exists action_receipts on actions (tenant_id, result_id) where result_id is not null;
    create or replace trigger stamp_update before update on sandbox_events for each row execute function stamp_update();
    create or replace view sandbox_results as
      select e.event_id, e.session_id, e.step_index, e.type, e.queued, e.created_at, e.updated_at, i.outcome, e.message_hash
      from sandbox_events e left join interactions i
      on i.tenant_id='${sandboxTenant}' and i.event_type=e.type and i.event_id=e.event_id::text
        and i.contact_id=e.session_id::text;
  `)
}
