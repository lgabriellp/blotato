import { readFile } from 'node:fs/promises'
import { type CreateTableBuilder, type Kysely, type QueryExecutorProvider, type SchemaModule, sql } from 'kysely'
import { runScript } from '../migration-script.ts'
import { sandboxTenant } from '../sandbox.ts'

export async function up<DB>(db: Kysely<DB>) {
  const { installed, queues } = await installationState(db)
  if (installed) return adopt(db)
  if (!queues) await runScript(db, await readFile(new URL('../../vendor/pgmq/pgmq.sql', import.meta.url), 'utf8'))

  // The PGMQ installer changes the session search path.
  await runScript(db, 'set local search_path=public')
  const { schema } = db
  await createTenants(schema)
  await createAutomations(schema)
  await createSandboxSessions(schema)
  await createSandboxEvents(schema)
  await createInteractions(schema)
  await createConversations(schema)
  await linkInteractionsToConversations(schema)
  await createActions(schema)
  await createDeadLetters(schema)

  await indexSandboxHistory(schema)
  await indexSandboxAttempts(schema)
  await indexConversationInteractions(schema)
  await limitActiveConversations(schema)
  await indexConversationsByContact(schema)
  await indexConversationExpiration(schema)
  await indexActiveAutomationConversations(schema)
  await indexActionReceipts(schema)
  await indexUnresolvedDeliveries(schema)
  await runScript(db, triggers)
  await runScript(db, "select pgmq.create('inbox'); select pgmq.create('outbox');")
}

async function installationState(db: QueryExecutorProvider) {
  const { rows } = await sql<{ installed: boolean; queues: boolean }>`
    select to_regclass('public.tenants') is not null as installed,
           to_regprocedure('pgmq.create(text)') is not null as queues
  `.execute(db)
  return rows[0]
}

// Check the deployed schema before adopting it. Keep existing IDs, timestamps and queue leases.
async function adopt(db: QueryExecutorProvider) {
  await runScript(
    db,
    `
    select t.test, a.active_revision, c.event_id, c.sandbox_session_id, c.reply_days,
      i.event_id, i.conversation_id, i.outcome, d.conversation_id, d.history_status,
      l.conversation_id, s.username, e.message_hash
    from tenants t, automations a, conversations c, interactions i, actions d, dead_letters l,
      sandbox_sessions s, sandbox_events e
    limit 0;
    do $check$ begin
      if exists (select from automations a
        cross join lateral (values (a.draft_config), (a.active_config)) as configs(config)
        where config is not null and (jsonb_typeof(config->'steps') is distinct from 'array'
          or not config ?& array['replyDays','maxConversationsPerPerson']))
        or exists (select from pgmq.q_inbox where message ? 'active_id'
          or (message ? 'prompt' and message->'prompt'->>'conversation_id' is null))
        or exists (select from pgmq.q_outbox where message->>'conversation_id' is null)
      then raise exception 'Unsupported automation or queue format. Expected the current conversation schema.'; end if;
    end $check$;
  `,
  )
}

function withTimestamps<T extends string, C extends string>(table: CreateTableBuilder<T, C>) {
  return table
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`statement_timestamp()`))
    .addColumn('updated_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`statement_timestamp()`))
}

function createTenants(schema: SchemaModule) {
  return schema
    .createTable('tenants')
    .addColumn('tenant_id', 'uuid', (col) => col.primaryKey())
    .addColumn('name', 'text', (col) => col.notNull())
    .addColumn('handle', 'text', (col) => col.notNull().unique())
    .addColumn('instagram_account_id', 'text', (col) => col.unique().check(sql`btrim(instagram_account_id) <> ''`))
    .addColumn('test', 'boolean', (col) => col.notNull().defaultTo(false))
    .$call(withTimestamps)
    .execute()
}

function createAutomations(schema: SchemaModule) {
  return schema
    .createTable('automations')
    .addColumn('tenant_id', 'uuid', (col) => col.references('tenants.tenant_id'))
    .addColumn('id', 'uuid')
    .addColumn('draft_config', 'jsonb', (col) => col.notNull())
    .addColumn('revision', 'integer', (col) => col.notNull().defaultTo(1))
    .addColumn('enabled_at', 'timestamptz')
    .addColumn('last_enabled_at', 'timestamptz')
    .addColumn('approved_at', 'timestamptz')
    .addColumn('archived_at', 'timestamptz')
    .addColumn('active_config', 'jsonb')
    .addColumn('active_revision', 'integer')
    .$call(withTimestamps)
    .addPrimaryKeyConstraint('automations_pkey', ['tenant_id', 'id'])
    .addCheckConstraint(
      'valid_activation',
      sql`
        revision > 0 and (
          (enabled_at is null and active_config is null and active_revision is null) or
          (enabled_at is not null and archived_at is null and active_config is not null and
            (active_revision is null or active_revision between 1 and revision) and
            (active_revision is distinct from revision or (approved_at is not null and draft_config=active_config)))
        )
      `,
    )
    .execute()
}

function createSandboxSessions(schema: SchemaModule) {
  return schema
    .createTable('sandbox_sessions')
    .addColumn('id', 'uuid', (col) => col.primaryKey())
    .addColumn('tenant_id', 'uuid', (col) => col.notNull())
    .addColumn('automation_id', 'uuid', (col) => col.notNull())
    .addColumn('revision', 'integer', (col) => col.notNull())
    .addColumn('username', 'text', (col) => col.notNull())
    .$call(withTimestamps)
    .addForeignKeyConstraint(
      'sandbox_sessions_tenant_id_automation_id_fkey',
      ['tenant_id', 'automation_id'],
      'automations',
      ['tenant_id', 'id'],
    )
    .execute()
}

function createSandboxEvents(schema: SchemaModule) {
  return schema
    .createTable('sandbox_events')
    .addColumn('event_id', 'uuid', (col) => col.primaryKey())
    .addColumn('session_id', 'uuid', (col) => col.notNull().references('sandbox_sessions.id'))
    .addColumn('step_index', 'integer', (col) => col.notNull())
    .addColumn('type', 'text', (col) => col.notNull())
    .addColumn('queued', 'boolean', (col) => col.notNull().defaultTo(false))
    .$call(withTimestamps)
    .addColumn('message_hash', 'text')
    .execute()
}

function createInteractions(schema: SchemaModule) {
  return schema
    .createTable('interactions')
    .addColumn('tenant_id', 'uuid', (col) => col.references('tenants.tenant_id').onDelete('cascade'))
    .addColumn('event_type', 'text')
    .addColumn('event_id', 'text')
    .addColumn('occurred_at', 'timestamptz')
    .addColumn('contact_id', 'text')
    .addColumn('denied_reason', 'text', (col) =>
      col.check(sql`denied_reason in ('conversation_active','conversation_limit')`),
    )
    .addColumn('conversation_id', 'uuid')
    .addColumn('step_index', 'integer', (col) => col.check(sql`step_index >= 0`))
    .addColumn('outcome', 'text', (col) =>
      col.check(sql`outcome in ('matched','unmatched','denied','deferred','ignored')`),
    )
    .$call(withTimestamps)
    .addPrimaryKeyConstraint('interactions_pkey', ['tenant_id', 'event_type', 'event_id'])
    .addCheckConstraint('supported_event', sql`event_type in ('comment.received','dm.received')`)
    .addCheckConstraint(
      'interactions_check',
      sql`outcome <> 'matched' or (conversation_id is not null and step_index is not null)`,
    )
    .execute()
}

function createConversations(schema: SchemaModule) {
  return schema
    .createTable('conversations')
    .addColumn('tenant_id', 'uuid', (col) => col.references('tenants.tenant_id'))
    .addColumn('id', 'uuid')
    .addColumn('automation_id', 'uuid', (col) => col.notNull())
    .addColumn('contact_id', 'text', (col) => col.notNull())
    .addColumn('event_type', 'text', (col) => col.notNull())
    .addColumn('event_id', 'text', (col) => col.notNull())
    .addColumn('steps', 'jsonb', (col) => col.notNull())
    .addColumn('step_index', 'integer', (col) =>
      col.notNull().check(sql`step_index between 1 and jsonb_array_length(steps)`),
    )
    .addColumn('status', 'text', (col) => col.notNull())
    .addColumn('expires_at', 'timestamptz')
    .addColumn('finished_at', 'timestamptz')
    .addColumn('automation_revision', 'integer', (col) => col.check(sql`automation_revision > 0`))
    .addColumn('last_comment_id', 'text')
    .addColumn('reply_days', 'integer', (col) => col.notNull().defaultTo(7).check(sql`reply_days between 1 and 365`))
    .addColumn('sandbox_session_id', 'uuid', (col) =>
      col
        .unique()
        .references('sandbox_sessions.id')
        .check(sql`
          (tenant_id=${sql.lit(sandboxTenant)}) = (sandbox_session_id is not null)
          and (sandbox_session_id is null or sandbox_session_id=automation_id)
        `),
    )
    .$call(withTimestamps)
    .addPrimaryKeyConstraint('conversations_pkey', ['tenant_id', 'id'])
    .addUniqueConstraint('conversations_tenant_id_automation_id_event_type_event_id_key', [
      'tenant_id',
      'automation_id',
      'event_type',
      'event_id',
    ])
    .addForeignKeyConstraint('conversation_automation', ['tenant_id', 'automation_id'], 'automations', [
      'tenant_id',
      'id',
    ])
    .addForeignKeyConstraint('originating_interaction', ['tenant_id', 'event_type', 'event_id'], 'interactions', [
      'tenant_id',
      'event_type',
      'event_id',
    ])
    .addCheckConstraint(
      'matching_trigger',
      sql`
        event_type is not distinct from (steps->0->>'type')
        and (steps->0->>'kind') is not distinct from 'trigger'
      `,
    )
    .addCheckConstraint(
      'valid_conversation',
      sql`
        status in ('running','waiting','completed','failed','cancelled','expired')
        and (status='completed') = (step_index=jsonb_array_length(steps))
        and (status in ('running','waiting')) = (finished_at is null)
        and (status <> 'waiting' or (expires_at is not null and steps->step_index->>'kind' is not distinct from 'trigger'))
        and (status <> 'running' or steps->step_index->>'kind' is not distinct from 'action')
        and (expires_at is null or status='waiting' or
          (status='running' and steps->(step_index+1)->>'kind' is not distinct from 'trigger'))
      `,
    )
    .execute()
}

function linkInteractionsToConversations(schema: SchemaModule) {
  return schema
    .alterTable('interactions')
    .addForeignKeyConstraint(
      'interactions_tenant_id_conversation_id_fkey',
      ['tenant_id', 'conversation_id'],
      'conversations',
      ['tenant_id', 'id'],
    )
    .execute()
}

function createActions(schema: SchemaModule) {
  return schema
    .createTable('actions')
    .addColumn('tenant_id', 'uuid')
    .addColumn('conversation_id', 'uuid')
    .addColumn('step_index', 'integer')
    .addColumn('status', 'text', (col) => col.notNull())
    .addColumn('attempts', 'integer', (col) => col.notNull())
    .addColumn('result_id', 'text')
    .addColumn('attempted_at', 'timestamptz')
    .addColumn('retried_at', 'timestamptz')
    .addColumn('history_checked_at', 'timestamptz')
    .addColumn('history_status', 'text')
    .$call(withTimestamps)
    .addPrimaryKeyConstraint('actions_pkey', ['tenant_id', 'conversation_id', 'step_index'])
    .addForeignKeyConstraint(
      'actions_tenant_id_conversation_id_fkey',
      ['tenant_id', 'conversation_id'],
      'conversations',
      ['tenant_id', 'id'],
    )
    .addCheckConstraint(
      'valid_action',
      sql`
        step_index >= 0 and attempts between 0 and 4
        and (status='accepted') = (result_id is not null)
        and (result_id is null or result_id ~ '[^[:space:]]')
        and (attempts>0 or attempted_at is null)
        and (attempts>1 or retried_at is null)
        and (retried_at is null or attempted_at is null or retried_at >= attempted_at)
        and case
          when status='pending' then attempts < 4
          when status in ('sending','accepted','failed') then attempts > 0
          when status in ('cancelled','unknown') then true
          else false end
      `,
    )
    .addCheckConstraint(
      'valid_history_check',
      sql`
        (history_status is null) = (history_checked_at is null)
        and history_status in ('matched','not_found','ambiguous','incomplete','unavailable')
        and (history_status <> 'matched' or status = 'accepted')
      `,
    )
    .execute()
}

function createDeadLetters(schema: SchemaModule) {
  return schema
    .createTable('dead_letters')
    .addColumn('tenant_id', 'uuid')
    .addColumn('conversation_id', 'uuid')
    .addColumn('step_index', 'integer')
    .addColumn('attempts', 'integer', (col) => col.notNull())
    .addColumn('reason', 'text', (col) => col.notNull())
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn('updated_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn('resolved_at', 'timestamptz')
    .addPrimaryKeyConstraint('dead_letters_pkey', ['tenant_id', 'conversation_id', 'step_index'])
    .addForeignKeyConstraint(
      'dead_letters_tenant_id_conversation_id_step_index_fkey',
      ['tenant_id', 'conversation_id', 'step_index'],
      'actions',
      ['tenant_id', 'conversation_id', 'step_index'],
    )
    .execute()
}

function indexSandboxHistory(schema: SchemaModule) {
  return schema.createIndex('sandbox_history').on('sandbox_sessions').column('tenant_id').execute()
}

function indexSandboxAttempts(schema: SchemaModule) {
  return schema.createIndex('sandbox_attempts').on('sandbox_events').columns(['session_id', 'created_at']).execute()
}

function indexConversationInteractions(schema: SchemaModule) {
  return schema
    .createIndex('conversation_interactions')
    .on('interactions')
    .columns(['tenant_id', 'conversation_id', 'created_at'])
    .where('conversation_id', 'is not', null)
    .execute()
}

function limitActiveConversations(schema: SchemaModule) {
  return schema
    .createIndex('one_active_conversation')
    .unique()
    .on('conversations')
    .columns(['tenant_id', 'contact_id'])
    .where(sql.ref('finished_at'), 'is', null)
    .execute()
}

function indexConversationsByContact(schema: SchemaModule) {
  return schema
    .createIndex('conversations_by_contact')
    .on('conversations')
    .columns(['tenant_id', 'contact_id', 'automation_id'])
    .execute()
}

function indexConversationExpiration(schema: SchemaModule) {
  return schema
    .createIndex('conversation_expiration')
    .on('conversations')
    .columns(['tenant_id', 'expires_at'])
    .where('expires_at', 'is not', null)
    .execute()
}

function indexActiveAutomationConversations(schema: SchemaModule) {
  return schema
    .createIndex('active_automation_conversations')
    .on('conversations')
    .columns(['tenant_id', 'automation_id'])
    .where(sql.ref('status'), 'in', ['running', 'waiting'])
    .execute()
}

function indexActionReceipts(schema: SchemaModule) {
  return schema
    .createIndex('action_receipts')
    .on('actions')
    .columns(['tenant_id', 'result_id'])
    .where('result_id', 'is not', null)
    .execute()
}

function indexUnresolvedDeliveries(schema: SchemaModule) {
  return schema
    .createIndex('unresolved_deliveries')
    .on('actions')
    .columns(['tenant_id', 'history_checked_at'])
    .where(sql.ref('status'), 'in', ['sending', 'unknown'])
    .execute()
}

const triggers = `
create or replace function stamp_update() returns trigger language plpgsql as $stamp$
begin
  new.created_at := old.created_at;
  new.updated_at := statement_timestamp();
  return new;
end
$stamp$;
do $timestamps$
declare tbl text;
begin
  foreach tbl in array array['tenants','automations','conversations','interactions','actions','dead_letters','sandbox_events'] loop
    execute format('create trigger stamp_update before update on %I for each row execute function stamp_update()',tbl);
  end loop;
end
$timestamps$;

create function protect_account() returns trigger language plpgsql as $guard$
begin
  if old.instagram_account_id is not null and old.instagram_account_id is distinct from new.instagram_account_id then
    raise exception 'Instagram account binding is immutable' using errcode='23514';
  end if;
  return new;
end
$guard$;
create trigger protect_account before update of instagram_account_id on tenants for each row execute function protect_account();
create or replace function check_action_step() returns trigger language plpgsql as $guard$
begin
  if not exists (select from conversations where tenant_id=new.tenant_id and id=new.conversation_id
    and new.step_index >= 0 and steps->new.step_index->>'kind'='action') then
    raise exception 'An action must reference an action step' using errcode='23514';
  end if;
  return new;
end
$guard$;
create or replace function check_revision() returns trigger language plpgsql as $guard$
begin
  if exists (select from automations where tenant_id=new.tenant_id and id=new.automation_id
    and (enabled_at is null or active_revision is distinct from new.automation_revision)) then
    raise exception 'Conversation must use the enabled revision' using errcode='23514';
  end if;
  return new;
end
$guard$;
create or replace function prevent_automation_delete() returns trigger language plpgsql as $guard$
begin
  if tg_op='DELETE' then raise exception 'Archive automations instead of deleting them' using errcode='23001'; end if;
  if tg_op='UPDATE' and old.archived_at is not null then raise exception 'Archived automations are read-only'; end if;
  if new.enabled_at is not null and new.active_revision is null and
    (tg_op='INSERT' or old.active_revision is not null or old.active_config is distinct from new.active_config) then
    raise exception 'Active revision is required' using errcode='23514';
  end if;
  if old.enabled_at is not null and new.enabled_at is null then
    update conversations set status='cancelled', expires_at=null
      where tenant_id=old.tenant_id and automation_id=old.id and status in ('running','waiting');
  end if;
  return new;
end
$guard$;
create or replace function guard_conversation() returns trigger language plpgsql as $guard$
begin
  if old.finished_at is not null or new.step_index not between old.step_index and old.step_index + 1 or
     (new.tenant_id,new.id,new.automation_id,new.automation_revision,new.contact_id,new.event_type,new.event_id,new.steps,new.reply_days,new.sandbox_session_id)
     is distinct from
     (old.tenant_id,old.id,old.automation_id,old.automation_revision,old.contact_id,old.event_type,old.event_id,old.steps,old.reply_days,old.sandbox_session_id)
  then raise exception 'Cannot replay or rewrite a conversation'; end if;
  if new.status in ('completed','failed','expired','cancelled') then
    new.finished_at := statement_timestamp();
    update actions set status=case when status='sending' then 'unknown' else 'cancelled' end
      where tenant_id=old.tenant_id and conversation_id=old.id and status in ('pending','sending');
  end if;
  return new;
end
$guard$;
create or replace trigger protect_conversation before update on conversations for each row execute function guard_conversation();
create trigger check_action_step before insert or update of tenant_id,conversation_id,step_index on actions
  for each row execute function check_action_step();
create trigger check_revision before insert on conversations for each row execute function check_revision();
create or replace trigger retain_automations before insert or delete or update on automations
  for each row execute function prevent_automation_delete();
`
