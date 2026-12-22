import type { QueryExecutorProvider } from 'kysely'
import { runScript } from './migration-script.ts'
import { sandboxTenant } from './sandbox.ts'

// Preserve event timestamps and let the console read outcomes without access to live contact IDs.
export async function up(db: QueryExecutorProvider) {
  await runScript(
    db,
    `
lock table interactions in share row exclusive mode;
alter table sandbox_events add column outcome text;
alter table sandbox_events disable trigger stamp_update;
update sandbox_events e set outcome=i.outcome from interactions i
  where i.tenant_id='${sandboxTenant}' and i.event_type=e.type and i.event_id=e.event_id::text
    and i.contact_id=e.session_id::text and i.outcome is not null;
alter table sandbox_events enable trigger stamp_update;

create function record_sandbox_outcome() returns trigger language plpgsql as $record$
begin
  update sandbox_events set outcome=new.outcome
    where event_id=new.event_id::uuid and type=new.event_type and session_id::text=new.contact_id;
  return new;
end
$record$;
create trigger record_sandbox_outcome after insert or update of outcome on interactions
  for each row when (new.tenant_id='${sandboxTenant}' and new.outcome is not null)
  execute function record_sandbox_outcome();
`,
  )
}
