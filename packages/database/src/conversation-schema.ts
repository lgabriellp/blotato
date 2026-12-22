// Upgrade the deployed schema in place. PostgreSQL preserves foreign keys and grants on rename.
export const upgradeConversations = `
alter table executions rename to conversations;
alter table actions rename column execution_id to conversation_id;
alter table dead_letters rename column execution_id to conversation_id;
alter table conversations rename constraint valid_execution to valid_conversation;
alter table conversations rename constraint execution_automation to conversation_automation;
alter index execution_expiration rename to conversation_expiration;
alter index active_automation_executions rename to active_automation_conversations;
alter index conversation_starts rename to conversations_by_contact;
drop trigger protect_execution on conversations;
drop function guard_execution();

-- A format change must not edit revision history or reject archived drafts.
alter table automations disable trigger retain_automations;
alter table automations disable trigger stamp_update;
update automations set
  draft_config = case when draft_config ? 'maxStarts' then
    (draft_config - 'maxStarts') || jsonb_build_object('maxConversationsPerPerson', draft_config->'maxStarts')
    else draft_config end,
  active_config = case when active_config ? 'maxStarts' then
    (active_config - 'maxStarts') || jsonb_build_object('maxConversationsPerPerson', active_config->'maxStarts')
    else active_config end
where draft_config ? 'maxStarts' or active_config ? 'maxStarts';
alter table automations enable trigger stamp_update;
alter table automations enable trigger retain_automations;

alter table interactions disable trigger stamp_update;
alter table interactions drop constraint interactions_denied_reason_check,
  add constraint interactions_denied_reason_check check (denied_reason in ('conversation_active','conversation_limit')) not valid,
  add column conversation_id uuid,
  add column step_index integer check (step_index >= 0),
  add column outcome text check (outcome in ('matched','unmatched','denied','deferred','ignored')),
  add foreign key (tenant_id,conversation_id) references conversations,
  add check (outcome <> 'matched' or (conversation_id is not null and step_index is not null));
create index conversation_interactions on interactions (tenant_id,conversation_id,created_at)
  where conversation_id is not null;

update interactions set outcome='denied',
  denied_reason=case when denied_reason='start_limit' then 'conversation_limit' else denied_reason end
where denied_reason is not null;
alter table interactions validate constraint interactions_denied_reason_check;
-- A historical event may have started several automations. Only link unambiguous openings.
with openings as (
  select tenant_id,event_type,event_id,min(id::text)::uuid as id
  from conversations group by tenant_id,event_type,event_id having count(*)=1
)
update interactions i set conversation_id=c.id, step_index=0, outcome='matched'
from openings c where (i.tenant_id,i.event_type,i.event_id)=(c.tenant_id,c.event_type,c.event_id);

-- Keep message IDs, visibility deadlines, leases and attempt counts.
update pgmq.q_outbox set message=(message - 'execution_id') ||
  jsonb_build_object('conversation_id',message->'execution_id') where message ? 'execution_id';
update pgmq.q_inbox set message=(message - 'active_id') ||
  jsonb_build_object('active_conversation_id',message->'active_id') where message ? 'active_id';
update pgmq.q_inbox set message=jsonb_set(message,'{prompt}',
  ((message->'prompt') - 'execution_id') || jsonb_build_object('conversation_id',message#>'{prompt,execution_id}'))
where message->'prompt' ? 'execution_id';

-- Redelivery also checks the stored interaction before resuming the original prompt.
update interactions i set outcome='deferred', conversation_id=c.id,
  step_index=(q.message#>>'{prompt,step_index}')::integer + 1
from pgmq.q_inbox q join conversations c on c.tenant_id::text=q.message->>'tenant_id'
  and c.id::text=q.message#>>'{prompt,conversation_id}'
where i.tenant_id=c.tenant_id and i.event_type=q.message#>>'{event,type}'
  and i.event_id=q.message#>>'{event,eventId}' and i.contact_id=q.message#>>'{event,contactId}';
alter table interactions enable trigger stamp_update;
`

// PostgreSQL does not rewrite references inside PL/pgSQL bodies when columns change.
export const conversationGuards = `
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
`
