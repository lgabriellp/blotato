import { readFile } from 'node:fs/promises'
import { type QueryExecutorProvider, sql } from 'kysely'
import { runScript } from './migration-script.ts'
import { sandboxTenant } from './sandbox.ts'

export async function up(db: QueryExecutorProvider) {
  const {
    rows: [state],
  } = await sql<{ installed: boolean; queues: boolean }>`
    select to_regclass('public.tenants') is not null as installed,
           to_regprocedure('pgmq.create(text)') is not null as queues
  `.execute(db)
  if (state.installed) return adopt(db)
  if (!state.queues) await runScript(db, await readFile(new URL('../vendor/pgmq/pgmq.sql', import.meta.url), 'utf8'))
  await runScript(db, schema)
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

const schema = `
set local search_path = public;
create table tenants (
  tenant_id uuid primary key, name text not null, handle text not null unique,
  instagram_account_id text unique check (btrim(instagram_account_id) <> ''),
  test boolean not null default false
);

create table automations (
  tenant_id uuid references tenants, id uuid, draft_config jsonb not null,
  revision integer not null default 1, enabled_at timestamptz, last_enabled_at timestamptz,
  approved_at timestamptz, archived_at timestamptz, active_config jsonb, active_revision integer,
  primary key (tenant_id,id),
  constraint valid_activation check (
    revision > 0 and (
      (enabled_at is null and active_config is null and active_revision is null) or
      (enabled_at is not null and archived_at is null and active_config is not null and
        (active_revision is null or active_revision between 1 and revision) and
        (active_revision is distinct from revision or (approved_at is not null and draft_config=active_config)))
    )
  )
);

create table sandbox_sessions (
  id uuid primary key, tenant_id uuid not null, automation_id uuid not null, revision integer not null,
  username text not null,
  created_at timestamptz not null default statement_timestamp(),
  updated_at timestamptz not null default statement_timestamp(),
  foreign key (tenant_id,automation_id) references automations
);
create index sandbox_history on sandbox_sessions (tenant_id);

create table interactions (
  tenant_id uuid references tenants on delete cascade, event_type text, event_id text,
  occurred_at timestamptz, contact_id text,
  denied_reason text check (denied_reason in ('conversation_active','conversation_limit')),
  conversation_id uuid, step_index integer check (step_index >= 0),
  outcome text check (outcome in ('matched','unmatched','denied','deferred','ignored')),
  primary key (tenant_id,event_type,event_id),
  constraint supported_event check (event_type in ('comment.received','dm.received')),
  check (outcome <> 'matched' or (conversation_id is not null and step_index is not null))
);

create table conversations (
  tenant_id uuid references tenants, id uuid, automation_id uuid not null,
  contact_id text not null, event_type text not null, event_id text not null,
  steps jsonb not null, step_index integer not null check (step_index between 1 and jsonb_array_length(steps)),
  status text not null, expires_at timestamptz, finished_at timestamptz,
  automation_revision integer check (automation_revision > 0), last_comment_id text,
  reply_days integer not null default 7 check (reply_days between 1 and 365),
  sandbox_session_id uuid unique references sandbox_sessions
    check ((tenant_id='${sandboxTenant}') = (sandbox_session_id is not null)
      and (sandbox_session_id is null or sandbox_session_id=automation_id)),
  primary key (tenant_id,id), unique (tenant_id,automation_id,event_type,event_id),
  constraint conversation_automation foreign key (tenant_id,automation_id) references automations,
  constraint originating_interaction foreign key (tenant_id,event_type,event_id) references interactions,
  constraint matching_trigger check (event_type is not distinct from (steps->0->>'type')
    and (steps->0->>'kind') is not distinct from 'trigger'),
  constraint valid_conversation check (
    status in ('running','waiting','completed','failed','cancelled','expired')
    and (status='completed') = (step_index=jsonb_array_length(steps))
    and (status in ('running','waiting')) = (finished_at is null)
    and (status <> 'waiting' or (expires_at is not null and steps->step_index->>'kind' is not distinct from 'trigger'))
    and (status <> 'running' or steps->step_index->>'kind' is not distinct from 'action')
    and (expires_at is null or status='waiting' or
      (status='running' and steps->(step_index+1)->>'kind' is not distinct from 'trigger'))
  )
);
alter table interactions add foreign key (tenant_id,conversation_id) references conversations;
create unique index one_active_conversation on conversations (tenant_id,contact_id) where finished_at is null;
create index conversations_by_contact on conversations (tenant_id,contact_id,automation_id);
create index conversation_expiration on conversations (tenant_id,expires_at) where expires_at is not null;
create index active_automation_conversations on conversations (tenant_id,automation_id)
  where status in ('running','waiting');

create table actions (
  tenant_id uuid, conversation_id uuid, step_index integer,
  status text not null, attempts integer not null, result_id text,
  attempted_at timestamptz, retried_at timestamptz, history_checked_at timestamptz, history_status text,
  primary key (tenant_id,conversation_id,step_index),
  foreign key (tenant_id,conversation_id) references conversations,
  constraint valid_action check (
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
  ),
  constraint valid_history_check check (
    (history_status is null) = (history_checked_at is null)
    and history_status in ('matched','not_found','ambiguous','incomplete','unavailable')
    and (history_status <> 'matched' or status = 'accepted')
  )
);
create index action_receipts on actions (tenant_id,result_id) where result_id is not null;
create index unresolved_deliveries on actions (tenant_id,history_checked_at)
  where status in ('sending','unknown');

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
  foreach tbl in array array['tenants','automations','conversations','interactions','actions'] loop
    execute format('alter table %I add column created_at timestamptz not null default statement_timestamp(),
      add column updated_at timestamptz not null default statement_timestamp()',tbl);
    execute format('create trigger stamp_update before update on %I for each row execute function stamp_update()',tbl);
  end loop;
end
$timestamps$;
create index conversation_interactions on interactions (tenant_id,conversation_id,created_at)
  where conversation_id is not null;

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

select pgmq.create('inbox');
select pgmq.create('outbox');
create table dead_letters (
 tenant_id uuid not null, conversation_id uuid not null, step_index integer not null,
 attempts integer not null, reason text not null, created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(), resolved_at timestamptz,
 primary key (tenant_id,conversation_id,step_index),
 foreign key (tenant_id,conversation_id,step_index) references actions
);
create trigger stamp_update before update on dead_letters for each row execute function stamp_update();

create table sandbox_events (
  event_id uuid primary key, session_id uuid not null references sandbox_sessions,
  step_index integer not null, type text not null, queued boolean not null default false,
  created_at timestamptz not null default statement_timestamp(),
  updated_at timestamptz not null default statement_timestamp(), message_hash text
);
create index sandbox_attempts on sandbox_events (session_id,created_at);
create trigger stamp_update before update on sandbox_events for each row execute function stamp_update();
`
