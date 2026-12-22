// Run once in a transaction for both fresh installations and pre-timestamp databases.
export const schema = `
create table if not exists tenants (
  tenant_id uuid primary key, name text not null, handle text not null unique
);
create table if not exists automations (
  tenant_id uuid references tenants, id uuid, config jsonb not null,
  primary key (tenant_id, id)
);
create table if not exists conversations (
  tenant_id uuid references tenants, id uuid, automation_id uuid not null,
  account_id text not null, sender_id text not null, event_type text not null, event_id text not null,
  steps jsonb not null, cursor integer not null check (cursor between 1 and jsonb_array_length(steps)),
  primary key (tenant_id, id), unique (tenant_id, automation_id, account_id, event_type, event_id)
);
create table if not exists interactions (
  tenant_id uuid references tenants on delete cascade, account_id text, event_type text, event_id text,
  primary key (tenant_id, account_id, event_type, event_id)
);
create table if not exists actions (
  tenant_id uuid, conversation_id uuid, step_index integer,
  state text not null, attempts integer not null, receipt text,
  primary key (tenant_id, conversation_id, step_index),
  foreign key (tenant_id, conversation_id) references conversations
);

alter table tenants add column instagram_account_id text unique check (btrim(instagram_account_id) <> '');
alter table automations
  add column if not exists revision integer not null default 1,
  add column if not exists enabled_at timestamptz,
  add column last_enabled_at timestamptz,
  add column approved_at timestamptz,
  add column archived_at timestamptz;

do $upgrade$
begin
  if exists (select from information_schema.columns where table_schema='public' and table_name='automations' and column_name='enabled') then
    alter table automations add column if not exists previous jsonb,
      add column if not exists archived boolean not null default false,
      add column if not exists approved boolean not null default false;
    alter table automations rename column previous to active_config;
    update automations set
      archived_at = case when archived then now() end,
      approved_at = case when approved or (enabled and active_config is null) then now() end,
      last_enabled_at = case when not enabled or archived then enabled_at end,
      enabled_at = case when enabled and not archived then coalesce(enabled_at, now()) end;
    alter table automations drop column enabled, drop column approved, drop column archived;
  else
    alter table automations add column active_config jsonb;
  end if;
end
$upgrade$;

alter table automations add constraint valid_activation check (
  enabled_at is null or (archived_at is null and (approved_at is not null or active_config is not null))
);

drop trigger if exists protect_conversation on conversations;
alter table conversations add column if not exists status text, add column if not exists wait_until timestamptz,
  add column finished_at timestamptz;
alter table actions add column last_attempt_at timestamptz, add column retried_at timestamptz;

insert into interactions (tenant_id, account_id, event_type, event_id)
  select tenant_id, account_id, event_type, event_id from conversations on conflict do nothing;

-- Only restore unambiguous account ownership. Unlinked profiles can still simulate.
with pairs as (select distinct tenant_id, account_id from interactions),
owners as (select *, count(*) over (partition by tenant_id) as accounts,
  count(*) over (partition by account_id) as profiles from pairs)
update tenants t set instagram_account_id = o.account_id from owners o
  where t.tenant_id=o.tenant_id and accounts=1 and profiles=1 and btrim(account_id) <> '';

update conversations set status = case
  when cursor = jsonb_array_length(steps) then 'completed'
  when steps->cursor->>'kind' = 'trigger' then 'waiting' else 'running' end
where status is null;
update conversations set wait_until = now() + interval '7 days' where status='waiting' and wait_until is null;
update conversations set status='expired', wait_until=null where wait_until <= now();
update conversations e set status='cancelled', wait_until=null where status in ('running','waiting') and not exists (
  select from automations a where a.tenant_id=e.tenant_id and a.id=e.automation_id and enabled_at is not null
);

-- A reply cannot safely be attributed to one of several legacy prompts.
with ambiguous as (
  select tenant_id, account_id, sender_id from conversations where wait_until is not null
  group by tenant_id, account_id, sender_id having count(*) > 1
)
update conversations e set status='cancelled', wait_until=null from ambiguous a
where (e.tenant_id,e.account_id,e.sender_id)=(a.tenant_id,a.account_id,a.sender_id) and e.wait_until is not null;

update conversations set finished_at=now() where status in ('completed','expired','cancelled','failed');
update actions a set state=case when state='sending' then 'unknown' else 'cancelled' end
  from conversations e where (e.tenant_id,e.id)=(a.tenant_id,a.conversation_id) and e.finished_at is not null
  and state in ('pending','sending');
-- Older conversations have no delivery history. Never resend an uncertain action.
insert into actions (tenant_id,conversation_id,step_index,state,attempts)
  select tenant_id,id,cursor,'unknown',0 from conversations where status='running' on conflict do nothing;

alter table conversations alter column status set not null,
  add constraint valid_conversation check (
    status in ('running','waiting','completed','failed','cancelled','expired')
    and (status='completed') = (cursor=jsonb_array_length(steps))
    and (status in ('running','waiting')) = (finished_at is null)
    and (status <> 'waiting' or (wait_until is not null and steps->cursor->>'kind' is not distinct from 'trigger'))
    and (status <> 'running' or steps->cursor->>'kind' is not distinct from 'action')
    and (wait_until is null or status='waiting' or
      (status='running' and steps->(cursor+1)->>'kind' is not distinct from 'trigger'))
  ),
  add constraint conversation_automation foreign key (tenant_id,automation_id)
    references automations (tenant_id,id) not valid;
-- Keep history from before deletion was prohibited. Always enforce the key for new writes.
do $validate$
begin
  if not exists (select from conversations e where not exists
    (select from automations a where a.tenant_id=e.tenant_id and a.id=e.automation_id)) then
    alter table conversations validate constraint conversation_automation;
  end if;
end
$validate$;

alter table actions add constraint valid_action check (
  state in ('pending','sending','accepted','unknown','failed','cancelled')
  and attempts between 0 and 4 and step_index >= 0
  and (state <> 'accepted' or (receipt is not null and receipt ~ '[^[:space:]]'))
);

create unique index one_active_conversation on conversations (tenant_id, account_id, sender_id)
  where wait_until is not null;
create index conversation_expiration on conversations (tenant_id, wait_until) where wait_until is not null;
create index active_automation_conversations on conversations (tenant_id, automation_id)
  where status in ('running','waiting');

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
`

// Upgrade the timestamp schema in place. Refuse to collapse distinct Instagram accounts.
export const normalizeData = `
do $ownership$
begin
  if exists (
    select from (select tenant_id,account_id from interactions union select tenant_id,account_id from conversations) e
    join tenants t using (tenant_id) where e.account_id is distinct from t.instagram_account_id
  ) then
    raise exception 'Resolve conflicting Instagram account ownership before removing account IDs';
  end if;
end
$ownership$;

drop trigger if exists retain_automations on automations;
drop trigger if exists protect_conversation on conversations;
alter table automations disable trigger stamp_update;
alter table conversations disable trigger stamp_update;
alter table interactions disable trigger stamp_update;
alter table actions disable trigger stamp_update;

alter table automations rename column config to draft_config;
alter table automations drop constraint valid_activation, add column active_revision integer;
-- Several drafts may have been saved since activation. Do not guess their predecessor.
update automations set
  active_revision = case when enabled_at is null then null when active_config is null then revision
    when revision=2 then 1 end,
  active_config = case when enabled_at is not null then coalesce(active_config, draft_config) end;
alter table automations add constraint valid_activation check (
  revision > 0 and (
    (enabled_at is null and active_config is null and active_revision is null) or
    (enabled_at is not null and archived_at is null and active_config is not null and
      (active_revision is null or active_revision between 1 and revision) and
      (active_revision is distinct from revision or (approved_at is not null and draft_config=active_config)))
  )
);

alter table interactions drop column account_id, add column occurred_at timestamptz;
alter table conversations drop column account_id, add column automation_revision integer check (automation_revision > 0);
alter table conversations rename column sender_id to contact_id;
alter table conversations rename column cursor to step_index;
alter table conversations rename column wait_until to expires_at;
update interactions set event_type='dm.received' where event_type='message.received';
update conversations set event_type='dm.received' where event_type='message.received';
update conversations e set automation_revision=1 from automations a
  where e.tenant_id=a.tenant_id and e.automation_id=a.id and a.revision=1
    and e.steps=a.draft_config->'steps';
alter table interactions add primary key (tenant_id,event_type,event_id),
  add constraint supported_event check (event_type in ('comment.received','dm.received'));
alter table conversations add unique (tenant_id,automation_id,event_type,event_id),
  add constraint originating_interaction foreign key (tenant_id,event_type,event_id)
    references interactions (tenant_id,event_type,event_id),
  add constraint matching_trigger check (event_type is not distinct from (steps->0->>'type')
    and (steps->0->>'kind') is not distinct from 'trigger');
create unique index one_active_conversation on conversations (tenant_id,contact_id) where expires_at is not null;

alter table actions drop constraint valid_action;
alter table actions rename column state to status;
alter table actions rename column receipt to result_id;
alter table actions rename column last_attempt_at to attempted_at;
-- On retried rows the old timestamp only identified the latest attempt.
update actions set retried_at=coalesce(retried_at,attempted_at), attempted_at=null where attempts>1;
alter table actions add constraint valid_action check (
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
);

do $verify$
begin
  if exists (select from actions a join conversations e on e.tenant_id=a.tenant_id and e.id=a.conversation_id
    where e.steps->a.step_index->>'kind' is distinct from 'action') then
    raise exception 'Resolve deliveries that do not reference action steps before upgrading';
  end if;
end
$verify$;

alter table automations enable trigger stamp_update;
alter table conversations enable trigger stamp_update;
alter table interactions enable trigger stamp_update;
alter table actions enable trigger stamp_update;

create function protect_account() returns trigger language plpgsql as $guard$
begin
  if old.instagram_account_id is not null and old.instagram_account_id is distinct from new.instagram_account_id then
    raise exception 'Instagram account binding is immutable' using errcode='23514';
  end if;
  return new;
end
$guard$;
create trigger protect_account before update of instagram_account_id on tenants for each row execute function protect_account();

create function check_action_step() returns trigger language plpgsql as $guard$
begin
  if not exists (select from conversations where tenant_id=new.tenant_id and id=new.conversation_id
    and new.step_index >= 0 and steps->new.step_index->>'kind'='action') then
    raise exception 'An action must reference an action step' using errcode='23514';
  end if;
  return new;
end
$guard$;
create trigger check_action_step before insert or update of tenant_id,conversation_id,step_index on actions
  for each row execute function check_action_step();

create function check_revision() returns trigger language plpgsql as $guard$
begin
  if exists (select from automations where tenant_id=new.tenant_id and id=new.automation_id
    and (enabled_at is null or active_revision is distinct from new.automation_revision)) then
    raise exception 'Conversation must use the enabled revision' using errcode='23514';
  end if;
  return new;
end
$guard$;
create trigger check_revision before insert on conversations for each row execute function check_revision();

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
create or replace trigger retain_automations before insert or delete or update on automations
  for each row execute function prevent_automation_delete();
`

// Column renames do not update field references inside PL/pgSQL functions.
export const conversationGuard = `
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
`

export const singleConversation = `
alter table interactions add column contact_id text, add column denied_reason text
  check (denied_reason in ('conversation_active','conversation_limit')),
  add column conversation_id uuid,
  add column step_index integer check (step_index >= 0),
  add column outcome text check (outcome in ('matched','unmatched','denied','deferred','ignored')),
  add foreign key (tenant_id,conversation_id) references conversations,
  add check (outcome <> 'matched' or (conversation_id is not null and step_index is not null));
create index conversation_interactions on interactions (tenant_id,conversation_id,created_at)
  where conversation_id is not null;

-- Preserve the first open conversation and close competing legacy runs through the conversation guard.
update conversations set status='expired', expires_at=null where expires_at <= statement_timestamp();
with ranked as (
  select tenant_id, id, row_number() over (
    partition by tenant_id, contact_id order by created_at, id
  ) as position from conversations where finished_at is null
)
update conversations e set status='cancelled', expires_at=null from ranked r
  where e.tenant_id=r.tenant_id and e.id=r.id and r.position > 1;

drop index one_active_conversation;
create unique index one_active_conversation on conversations (tenant_id,contact_id) where finished_at is null;
create index conversations_by_contact on conversations (tenant_id,contact_id,automation_id);
`

export const historyChecks = `
alter table actions add column history_checked_at timestamptz,
  add column history_status text,
  add constraint valid_history_check check (
    (history_status is null) = (history_checked_at is null)
    and history_status in ('matched','not_found','ambiguous','incomplete','unavailable')
    and (history_status <> 'matched' or status = 'accepted')
  );
create index unresolved_deliveries on actions (tenant_id,history_checked_at)
  where status in ('sending','unknown');
`

export const durableQueues = `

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
select pgmq.send('outbox', jsonb_build_object('tenant_id',tenant_id,'conversation_id',conversation_id,
 'step_index',step_index,'attempts',attempts)) from actions where status='pending';
`
