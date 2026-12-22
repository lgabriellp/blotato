import { type Kysely, sql } from 'kysely'
import { runScript } from '../migration-script.ts'
import { sandboxTenant } from '../sandbox.ts'

type OutcomeTables = {
  sandbox_events: { event_id: string; session_id: string; type: string; outcome: string | null }
  interactions: {
    tenant_id: string
    event_type: string
    event_id: string
    contact_id: string | null
    outcome: string | null
  }
}

export async function up(db: Kysely<OutcomeTables>) {
  await runScript(db, 'lock table interactions in share row exclusive mode')
  await addOutcome(db)
  // Preserve event timestamps while copying previously recorded outcomes.
  await runScript(db, 'alter table sandbox_events disable trigger stamp_update')
  await backfillOutcomes(db)
  await runScript(db, 'alter table sandbox_events enable trigger stamp_update')
  await runScript(db, recordOutcome)
}

function addOutcome(db: Kysely<OutcomeTables>) {
  return db.schema.alterTable('sandbox_events').addColumn('outcome', 'text').execute()
}

function backfillOutcomes(db: Kysely<OutcomeTables>) {
  return db
    .updateTable('sandbox_events')
    .from('interactions')
    .set((eb) => ({ outcome: eb.ref('interactions.outcome') }))
    .where('interactions.tenant_id', '=', sandboxTenant)
    .whereRef('interactions.event_type', '=', 'sandbox_events.type')
    .where('interactions.event_id', '=', sql<string>`sandbox_events.event_id::text`)
    .where('interactions.contact_id', '=', sql<string>`sandbox_events.session_id::text`)
    .where('interactions.outcome', 'is not', null)
    .execute()
}

const recordOutcome = `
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
`
