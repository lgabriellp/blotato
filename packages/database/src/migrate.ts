import { Migrator } from 'kysely/migration'
import type { Database } from './database.ts'
import { runScript } from './migration-script.ts'
import * as baseline from './migrations/001_baseline.ts'
import * as sandboxOutcomes from './migrations/002_sandbox_outcomes.ts'
import { sandboxAccount, sandboxTenant } from './sandbox.ts'
import { atomic } from './transaction.ts'

const provider = {
  async getMigrations() {
    return { '001_baseline': baseline, '002_sandbox_outcomes': sandboxOutcomes }
  },
}

export function migrate(db: Database, runtimeRoles?: boolean) {
  return atomic(db, async (trx) => {
    await runScript(trx, 'set local search_path=public; select pg_advisory_xact_lock(45261988);')
    const { error } = await new Migrator({ db: trx, provider }).migrateToLatest()
    if (error) throw error
    await runScript(trx, sandbox)
    if (runtimeRoles !== undefined) await runScript(trx, smoke)
    if (runtimeRoles) await runScript(trx, grants)
  })
}

const sandbox = `
  insert into tenants (tenant_id, name, handle, instagram_account_id, test)
  values ('${sandboxTenant}', 'Sandbox', 'internal:sandbox', '${sandboxAccount}', true)
  on conflict (tenant_id) do nothing;
  do $$ begin
    if not exists (select from tenants where tenant_id='${sandboxTenant}' and test and instagram_account_id='${sandboxAccount}')
      then raise exception 'Sandbox profile is already in use'; end if;
  end $$;
`

const smoke = `
  insert into tenants (tenant_id, name, handle, instagram_account_id, test)
    values ('9dc68b8c-44e6-4a47-84c1-4fac02345e3a', 'Smoke test', 'blotato.smoke', 'test:smoke', true)
    on conflict (tenant_id) do nothing;
  do $check$ begin
    if not exists (select from tenants where tenant_id='9dc68b8c-44e6-4a47-84c1-4fac02345e3a'
      and test and instagram_account_id='test:smoke')
    then raise exception 'The smoke profile ID is already in use.'; end if;
  end $check$;
`

const grants = `
  grant usage on schema public to console, api, worker;
  grant select, insert (tenant_id, name, handle), update (name, handle), delete on tenants to console;
  grant select, insert, update on automations to console;
  -- Disabling an automation cancels conversations and pending actions through triggers.
  grant select, update (status, expires_at) on conversations to console;
  grant select (tenant_id, conversation_id, created_at, event_type, step_index, outcome) on interactions to console;
  grant select, update (status) on actions to console;

  grant select, insert on sandbox_sessions, sandbox_events to console;
  grant select (session_id, event_id, type), update (outcome) on sandbox_events to worker;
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
`
